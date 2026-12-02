export const dynamic = 'force-dynamic'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getEffectiveUser } from '@/lib/auth/effective-user'
import type { SupabaseClient } from '@supabase/supabase-js'
import { InboxSidebar } from '@/components/inbox/InboxSidebar'
import { InboxResponsiveShell } from '@/components/inbox/InboxResponsiveShell'
import { TopNav } from '@/components/layout/TopNav'
import type { AppUser, ConversationListItem } from '@/types/db'

function formatSharePreview(body: string): string {
  if (body.startsWith('<<<req-share:')) {
    const m = body.match(/^<<<req-share:[^:]+:(.+)>>>$/)
    const title = m?.[1]?.trim() || 'requerimiento'
    return `Compartió el requerimiento: ${title}`
  }
  return body
}

async function loadInitialList(): Promise<ConversationListItem[]> {
  try {
    return await _loadInitialList()
  } catch (e) {
    console.error('[inbox layout] loadInitialList falló:', e)
    return []
  }
}

async function _loadInitialList(): Promise<ConversationListItem[]> {
  const ctx = await getEffectiveUser()
  if (!ctx) return []
  const userId = ctx.appUser.id
  const isAdmin = ctx.appUser.role === 'admin'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: SupabaseClient<any, 'public', any> = ctx.isImpersonating
    ? createAdminClient()
    : await createClient()

  type ConvRow = { id: string; type: 'dm' | 'channel'; name: string | null; last_message_at: string }

  // Conversaciones del usuario (DMs + canales donde es miembro). RLS-respetada.
  const { data: convsRaw } = await supabase
    .from('conversations')
    .select('id, type, name, last_message_at')
    .order('last_message_at', { ascending: false })
  let convs = (convsRaw ?? []) as ConvRow[]

  // Si es admin, también traemos TODOS los canales que no estén en su lista
  // — admins ven cualquier canal aunque no sean miembros. Si por cualquier
  // razón esta query falla (env vars, schema desactualizado, etc.) seguimos
  // con la lista propia del usuario sin romper la página.
  if (isAdmin && !ctx.isImpersonating) {
    try {
      const adminClient = createAdminClient()
      const knownIds = new Set(convs.map((c) => c.id))
      const { data: allChannelsRaw, error: extraErr } = await adminClient
        .from('conversations')
        .select('id, type, name, last_message_at')
        .in('type', ['channel', 'voice_channel'])
        .order('last_message_at', { ascending: false })
      if (!extraErr) {
        const extra = ((allChannelsRaw ?? []) as ConvRow[]).filter(
          (c) => !knownIds.has(c.id)
        )
        if (extra.length > 0) {
          convs = [...convs, ...extra].sort((a, b) =>
            b.last_message_at.localeCompare(a.last_message_at)
          )
        }
      } else {
        console.warn('[inbox layout] admin channels fetch failed:', extraErr.message)
      }
    } catch (e) {
      console.warn('[inbox layout] admin channels block threw:', e)
    }
  }

  if (convs.length === 0) return []

  const ids = convs.map((c) => c.id)

  const { data: myMembersRaw } = await supabase
    .from('conversation_members')
    .select('conversation_id, last_read_at')
    .eq('user_id', userId)
    .in('conversation_id', ids)
  const lastReadByConv = new Map<string, string>()
  for (const m of (myMembersRaw ?? []) as Array<{ conversation_id: string; last_read_at: string }>) {
    lastReadByConv.set(m.conversation_id, m.last_read_at)
  }

  type MemberRow = {
    conversation_id: string
    user_id: string
    user: { id: string; full_name: string; avatar_url: string | null; deactivated_at: string | null } | null
  }
  const counterpartByConv = new Map<string, ConversationListItem['counterpart']>()
  // DMs cuyo otro participante fue dado de baja: se ocultan de la lista (los datos no se tocan).
  const deactivatedDmIds = new Set<string>()
  const dmIds = convs.filter((c) => c.type === 'dm').map((c) => c.id)
  if (dmIds.length > 0) {
    const { data: membersRaw } = await supabase
      .from('conversation_members')
      .select('conversation_id, user_id, user:users!conversation_members_user_id_fkey(id, full_name, avatar_url, deactivated_at)')
      .in('conversation_id', dmIds)
    for (const m of (membersRaw ?? []) as unknown as MemberRow[]) {
      if (m.user_id !== userId && m.user) {
        if (m.user.deactivated_at) deactivatedDmIds.add(m.conversation_id)
        counterpartByConv.set(m.conversation_id, {
          id: m.user.id,
          full_name: m.user.full_name,
          avatar_url: m.user.avatar_url,
        })
      }
    }
  }

  const { data: lastMsgsRaw } = await supabase
    .from('messages')
    .select('conversation_id, body, created_at')
    .in('conversation_id', ids)
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(500)
  const previewByConv = new Map<string, string>()
  for (const m of (lastMsgsRaw ?? []) as Array<{ conversation_id: string; body: string; created_at: string }>) {
    if (!previewByConv.has(m.conversation_id)) previewByConv.set(m.conversation_id, formatSharePreview(m.body))
  }

  // Unread counts — todas las queries en paralelo para evitar N+1 secuencial
  // que desborda el timeout de Vercel cuando el usuario tiene muchas conversaciones.
  const unreadCounts = await Promise.all(
    convs.map(async (c) => {
      const lastRead = lastReadByConv.get(c.id)
      if (!lastRead) return 0
      const { count } = await supabase
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', c.id)
        .is('deleted_at', null)
        .neq('user_id', userId)
        .gt('created_at', lastRead)
      return count ?? 0
    })
  )

  const items: ConversationListItem[] = convs
    .map((c, i) => ({
    id: c.id,
    type: c.type,
    name: c.name,
    last_message_at: c.last_message_at,
    unread_count: unreadCounts[i],
    counterpart: c.type === 'dm' ? counterpartByConv.get(c.id) ?? null : null,
    last_message_preview: previewByConv.get(c.id) ?? null,
  }))
    .filter((item) => !(item.type === 'dm' && deactivatedDmIds.has(item.id)))
  return items
}

async function loadAllUsers(): Promise<Pick<AppUser, 'id' | 'full_name' | 'avatar_url' | 'role'>[]> {
  try {
    const supabase = await createClient()
    const { data } = await supabase
      .from('users')
      .select('id, full_name, avatar_url, role')
      .neq('role', 'client')
      // Personal dado de baja (deleteUser lo desactiva si tiene historial): no se ofrece para chats nuevos.
      .is('deactivated_at', null)
      .order('full_name', { ascending: true })
    return (data ?? []) as Pick<AppUser, 'id' | 'full_name' | 'avatar_url' | 'role'>[]
  } catch (e) {
    console.error('[inbox layout] loadAllUsers falló:', e)
    return []
  }
}

export default async function InboxLayout({ children }: { children: React.ReactNode }) {
  let initialList: ConversationListItem[] = []
  let allUsers: Pick<AppUser, 'id' | 'full_name' | 'avatar_url' | 'role'>[] = []

  try {
    ;[initialList, allUsers] = await Promise.all([loadInitialList(), loadAllUsers()])
  } catch (e) {
    console.error('[inbox layout] Promise.all falló:', e)
  }

  return (
    <div className="flex flex-col h-full">
      <TopNav title="Equipo" />
      <div className="flex-1 min-h-0">
        <InboxResponsiveShell
          sidebar={<InboxSidebar initialList={initialList} allUsers={allUsers} />}
        >
          {children}
        </InboxResponsiveShell>
      </div>
    </div>
  )
}

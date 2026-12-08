import { randomBase64Url, sha256Hex } from './lib/crypto.js'
import { getSessionById } from './lib/auth.js'

const ttl = 86400000
const SNAPSHOT_INTERVAL_MS = 10000
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
const fail = (message, status) => json({ success: false, error: { code: status === 401 ? 'UNAUTHORIZED' : 'ROOM_ERROR', message } }, status)
function contentOf(value) {
  const sourceId = String(value?.sourceId || '')
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(sourceId) || !/^[\w-]{1,128}$/.test(value.detailId) || ![value.lineIndex,value.episodeIndex].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('无效的剧集或资源')
  const sourceName = String(value.sourceName || sourceId).trim().slice(0,80) || sourceId
  return { sourceId, sourceName, detailId: String(value.detailId), title: String(value.title || '').slice(0,200), episodeLabel: String(value.episodeLabel || '').slice(0,100), lineIndex: value.lineIndex, episodeIndex: value.episodeIndex }
}
function playbackOf(p) {
  if (!p || !['playing','paused'].includes(p.state) || !Number.isFinite(p.position) || p.position < 0 || !Number.isFinite(p.playbackRate) || p.playbackRate < .25 || p.playbackRate > 4) throw Error('播放状态无效')
  return { state: p.state, position: p.position, playbackRate: p.playbackRate, effectiveAt: Date.now() }
}
export class WatchRoom {
  constructor(ctx, env) {
    this.ctx = ctx
    this.db = env.DB
    this.env = env
    this.authCache = new Map()
    this.authTasks = new Map()
  }
  async ticket(r, request) {
    const entries = await this.ctx.storage.list({ prefix: 'ticket:' })
    for (const [key, item] of entries) if (item.expiresAt <= Date.now()) await this.ctx.storage.delete(key)
    if ((await this.ctx.storage.list({ prefix: 'ticket:' })).size >= 64) return null
    const ticket = randomBase64Url(32)
    const expiresAt = Date.now() + 60000
    await this.ctx.storage.put(`ticket:${await sha256Hex(ticket)}`, {
      member: request.headers.get('x-member'), sessionId: request.headers.get('x-session'),
      origin: request.headers.get('x-origin') || '', expiresAt,
    })
    return { ticket, ticketExpiresAt: expiresAt }
  }
  async validSession(attachment) {
    const now = Date.now()
    const cached = this.authCache.get(attachment.sessionId)
    if (cached && cached.checkedAt > now - 30000 && cached.user?.expiresAt > now && cached.user.id === attachment.member) return cached.user
    let task = this.authTasks.get(attachment.sessionId)
    if (!task) {
      task = getSessionById(this.env, attachment.sessionId).then(user => {
        this.authCache.set(attachment.sessionId, { user, checkedAt: Date.now() })
        return user
      }).finally(() => this.authTasks.delete(attachment.sessionId))
      this.authTasks.set(attachment.sessionId, task)
    }
    const user = await task
    return user?.id === attachment.member && user.expiresAt > Date.now() ? user : null
  }
  async fetch(request) {
    const [,id,action] = new URL(request.url).pathname.split('/')
    // Database validation is outside the room-state critical section.
    let socketTicket, account
    if (action === 'socket') {
      const token = new URL(request.url).searchParams.get('ticket') || ''
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return fail('连接票据无效',403)
      socketTicket = await this.ctx.storage.get(`ticket:${await sha256Hex(token)}`)
      if (!socketTicket || socketTicket.expiresAt <= Date.now() || socketTicket.origin !== (request.headers.get('x-origin') || '')) return fail('连接票据已失效',403)
      account = await getSessionById(this.env, socketTicket.sessionId)
      if (!account || account.id !== socketTicket.member) return fail('登录已失效',401)
    }
    return this.ctx.blockConcurrencyWhile(async () => {
      const member = socketTicket?.member || request.headers.get('x-member')
      let room = await this.ctx.storage.get('room')
      if (action === 'create') {
        if (room) return fail('房间已存在',409)
        const body = await request.json()
        let content, playback
        try { content = contentOf(body.content); playback = playbackOf(body.playback) } catch (e) { return fail(e.message,400) }
        const invite = randomBase64Url(32), at = Date.now()
        room = {
          roomId:id,
          content,
          playback,
          leaderMemberId:member,
          members: [{ id: member, name: request.headers.get('x-user-name') || '房主', lastSeenAt: at }],
          inviteHash:await sha256Hex(invite),
          stateVersion:1,
          expiresAt:at+ttl,
          status:'creating',
        }
        // Persist a recoverable state before crossing the DO/D1 boundary.
        await this.ctx.storage.setAlarm(Math.min(room.expiresAt, Date.now() + 30000))
        await this.ctx.storage.put('room',room)
        await this.db.batch([
          this.db.prepare(`INSERT INTO watch_rooms(room_id,owner_user_id,invite_token_hash,source_id,source_name,detail_id,title,episode_label,line_index,episode_index,playback_state,position_seconds,playback_rate,state_version,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,request.headers.get('x-owner-user'),room.inviteHash,content.sourceId,content.sourceName,content.detailId,content.title,content.episodeLabel,content.lineIndex,content.episodeIndex,playback.state,playback.position,playback.playbackRate,1,at,at,room.expiresAt),
          this.db.prepare('INSERT INTO watch_room_members(room_id,member_id,user_id,role,joined_at,last_seen_at) VALUES(?,?,?,?,?,?)').bind(id,member,request.headers.get('x-owner-user'),'owner',at,at),
        ])
        room.status='active'
        await this.ctx.storage.put('room',room)
        return json({data:{roomId:id,inviteToken:invite,...await this.ticket(room, request)}})
      }
      if (action === 'leave' && (!room || !room.members.some(item => item.id === member))) return json({data:{}})
      if (!room || room.status !== 'active' || Date.now() >= room.expiresAt) return fail('房间已关闭或过期',410)
      if (action === 'join') {
        const {invite} = await request.json()
        if (room.members.some(item => item.id === member)) return json({data:{memberId:member,content:room.content,...await this.ticket(room,request)}})
        if (!invite || await sha256Hex(invite) !== room.inviteHash) return fail('邀请链接无效',403)
        if (room.members.length >= 8) return fail('房间已满',409)
        await this.db.prepare("INSERT OR REPLACE INTO watch_room_members(room_id,member_id,user_id,role,joined_at,last_seen_at) VALUES(?,?,?,'viewer',?,?)").bind(id,member,member,Date.now(),Date.now()).run()
        const name = request.headers.get('x-user-name') || '成员'
        room.members.push({ id: member, name, lastSeenAt: Date.now() })
        await this.ctx.storage.put('room',room)
        this.broadcast(room)
        this.broadcastMessage(room, { kind:'system', text:`${name} 加入了房间`, createdAt:Date.now() })
        return json({data:{memberId:member,content:room.content,...await this.ticket(room,request)}})
      }
      if (!room.members.some(item => item.id === member)) return fail('请先加入房间',403)
      if (action === 'info') return json({data:{roomId:id,content:room.content}})
      if (action === 'connection-ticket') {
        const result = await this.ticket(room, request)
        return result ? json({data:result}) : fail('连接请求过于频繁',429)
      }
      if (action === 'close') return member === room.leaderMemberId ? this.finish(room) : fail('只有房主可以关闭',403)
      if (action === 'leave') {
        room.members = room.members.filter(item => item.id !== member)
        if (!room.members.length) return this.finish(room)
        if (room.leaderMemberId === member) room.leaderMemberId = room.members[0].id
        room.stateVersion++
        await this.ctx.storage.put('room', room)
        for (const socket of this.ctx.getWebSockets(member)) socket.close(4004,'已离开房间')
        this.broadcast(room)
        await this.db.prepare('DELETE FROM watch_room_members WHERE room_id=? AND member_id=?').bind(id,member).run()
        return json({data:{}})
      }
      if (action !== 'socket' || !room.members.some(item => item.id === member)) return fail('请先加入房间',403)
      const ticketKey = `ticket:${await sha256Hex(new URL(request.url).searchParams.get('ticket'))}`
      // Recheck inside the serialized operation, then consume exactly once.
      const available = await this.ctx.storage.get(ticketKey)
      if (!available || available.expiresAt <= Date.now() || account.expiresAt <= Date.now()) return fail('票据已被使用或过期',403)
      await this.ctx.storage.delete(ticketKey)
      const pair = new WebSocketPair()
      for (const socket of this.ctx.getWebSockets(member)) socket.close(4001,'此成员已重新连接')
      this.ctx.acceptWebSocket(pair[1],[member])
      pair[1].serializeAttachment({member, sessionId:socketTicket.sessionId, count:0, since:Date.now(), expiresAt:account.expiresAt, connectionId:crypto.randomUUID()})
      this.authCache.set(account.sessionId, { user:account, checkedAt:Date.now() })
      const profile = room.members.find(item => item.id === member)
      profile.lastSeenAt = Date.now(); delete profile.disconnectedAt
      await this.ctx.storage.put('room',room)
      this.sendState(pair[1],room)
      return new Response(null,{status:101,webSocket:pair[0]})
    })
  }
  sendState(ws,r) {
    const {inviteHash,...state} = r
    ws.send(JSON.stringify({
      ...state,
      type:'room_state',
      memberId:ws.deserializeAttachment().member,
      members: state.members.map(item => item.id),
      memberProfiles: state.members,
      serverAt:Date.now(),
    }))
  }
  broadcast(r) { for (const ws of this.ctx.getWebSockets()) if (ws.readyState === 1) this.sendState(ws,r) }
  broadcastMessage(r, message) {
    const payload = JSON.stringify({ type: 'chat_message', message })
    for (const ws of this.ctx.getWebSockets()) if (ws.readyState === 1) ws.send(payload)
  }
  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > 8192) return ws.close(1009,'消息过大')
    try {
      if (!await this.validSession(ws.deserializeAttachment())) return ws.close(4003,'登录已失效')
    } catch { return ws.close(4003,'无法校验登录，请重新连接') }
    await this.ctx.blockConcurrencyWhile(async () => {
      const r = await this.ctx.storage.get('room'), a = ws.deserializeAttachment()
      if (!r || r.status !== 'active' || r.expiresAt <= Date.now() || !r.members.some(item => item.id === a.member)) return ws.close(4004,'房间已关闭或成员已退出')
      if (Date.now()-a.since >= 1000) { a.count=0; a.since=Date.now() }
      if (++a.count > 20) return ws.close(1008,'操作过于频繁')
      ws.serializeAttachment(a)
      let m
      try { m = JSON.parse(raw) } catch { return ws.close(1007,'消息格式错误') }
      if (m?.type === 'ping') return ws.send(JSON.stringify({type:'pong',sent:m.sent,serverAt:Date.now()}))
      if (m?.type === 'manual_sync') return this.sendState(ws,r)
      const sender = r.members.find(item => item.id === a.member)
      if (m?.type === 'chat') {
        a.chatSince ||= Date.now()
        if (Date.now()-a.chatSince >= 2000) { a.chatCount=0; a.chatSince=Date.now() }
        a.chatCount=(a.chatCount || 0)+1
        if (a.chatCount>3) return ws.close(1008,'聊天过于频繁')
        ws.serializeAttachment(a)
        const text = typeof m.text === 'string' ? m.text.trim().slice(0, 50) : ''
        if (!text) return ws.send(JSON.stringify({type:'error',message:'消息不能为空'}))
        this.broadcastMessage(r, { kind: 'chat', memberId: a.member, name: sender?.name || '成员', text, createdAt: Date.now() })
        return
      }
      if (!m || (a.member !== r.leaderMemberId && m.type !== 'leave')) return ws.send(JSON.stringify({type:'error',message:'只有房主可以操作'}))
      if (m.stateVersion !== r.stateVersion) return this.sendState(ws,r)
      if (m.type === 'close' || (m.type === 'leave' && r.members.length === 1)) return this.finish(r)
      let removed
      try {
        if (m.type === 'transfer' && r.members.some(item => item.id === m.to)) r.leaderMemberId = m.to
        else if (m.type === 'leave' || (m.type === 'remove' && m.to !== r.leaderMemberId && r.members.some(item => item.id === m.to))) {
          removed = m.type === 'leave' ? a.member : m.to
          r.members = r.members.filter(item => item.id !== removed)
          if (removed === r.leaderMemberId) r.leaderMemberId = r.members[0]?.id
        } else if (m.type === 'change_episode') { r.content=contentOf(m.content); r.playback=playbackOf(m.playback) }
        else if (['play','pause','seek','rate_change'].includes(m.type)) r.playback=playbackOf(m.playback)
        else throw Error('无效操作')
      } catch(e) { return ws.send(JSON.stringify({type:'error',message:e.message})) }
      r.stateVersion++
      await this.ctx.storage.put('room',r)
      if (removed) for (const socket of this.ctx.getWebSockets(removed)) socket.close(4004,'已离开房间')
      this.broadcast(r)
      if (removed) {
        this.broadcastMessage(r, { kind: 'system', text: `${sender?.name || '成员'} 离开了房间`, createdAt: Date.now() })
      } else if (m.type === 'change_episode') {
        this.broadcastMessage(r, { kind: 'system', text: `${sender?.name || '房主'} 切换了剧集`, createdAt: Date.now() })
      } else if (m.type === 'play') {
        this.broadcastMessage(r, { kind: 'system', text: `${sender?.name || '房主'} 开始播放`, createdAt: Date.now() })
      } else if (m.type === 'pause') {
        this.broadcastMessage(r, { kind: 'system', text: `${sender?.name || '房主'} 暂停了播放`, createdAt: Date.now() })
      } else if (m.type === 'rate_change') {
        this.broadcastMessage(r, { kind: 'system', text: `${sender?.name || '房主'} 调整了播放倍速`, createdAt: Date.now() })
      }
      if (removed) await this.db.prepare('DELETE FROM watch_room_members WHERE room_id=? AND member_id=?').bind(r.roomId,removed).run()
      if (removed || m.type==='transfer') await this.db.prepare("UPDATE watch_room_members SET role=CASE WHEN member_id=? THEN 'owner' ELSE 'viewer' END WHERE room_id=?").bind(r.leaderMemberId,r.roomId).run()
      const lowFrequencyEvent = ['change_episode', 'transfer', 'remove', 'leave'].includes(m.type)
      if (!lowFrequencyEvent) {
        const alarm = await this.ctx.storage.getAlarm()
        if (alarm === null || alarm >= r.expiresAt) {
          await this.ctx.storage.setAlarm(Math.min(Date.now() + SNAPSHOT_INTERVAL_MS, r.expiresAt))
        }
        return
      }
      const statements = [this.snapshot(r)]
      if (lowFrequencyEvent) {
        statements.push(
          this.db.prepare('INSERT INTO watch_room_events(room_id,member_id,event_type,payload,created_at) VALUES(?,?,?,?,?)')
            .bind(r.roomId,a.member,m.type,JSON.stringify({ version: r.stateVersion }),Date.now()),
        )
      }
      if (statements.length) await this.db.batch(statements)
    })
  }
  snapshot(r) {
    const p = r.playback, c = r.content
    return this.db.prepare('UPDATE watch_rooms SET source_id=?,source_name=?,detail_id=?,title=?,episode_label=?,line_index=?,episode_index=?,playback_state=?,position_seconds=?,playback_rate=?,updated_at=?,state_version=? WHERE room_id=? AND state_version<?')
            .bind(c.sourceId,c.sourceName,c.detailId,c.title,c.episodeLabel,c.lineIndex,c.episodeIndex,p.state,p.position,p.playbackRate,p.effectiveAt,r.stateVersion,r.roomId,r.stateVersion)
  }
  async finish(r) {
    r.status='closed'
    await this.ctx.storage.setAlarm(Date.now()+30000)
    await this.ctx.storage.put('room',r)
    for (const ws of this.ctx.getWebSockets()) ws.close(4004,'房间已关闭')
    await this.db.batch(['watch_room_events','watch_room_members','watch_rooms'].map(table => this.db.prepare(`DELETE FROM ${table} WHERE room_id=?`).bind(r.roomId)))
    await this.ctx.storage.deleteAll()
    await this.ctx.storage.deleteAlarm()
    return json({data:{}})
  }
  async webSocketClose(ws) {
    const member = ws.deserializeAttachment()?.member
    await this.ctx.blockConcurrencyWhile(async () => {
      const r = await this.ctx.storage.get('room')
      if (!r || this.ctx.getWebSockets(member).some(s => s !== ws && s.readyState === 1)) return
      const profile = r.members.find(item => item.id === member)
      if (profile) { profile.disconnectedAt = Date.now(); await this.ctx.storage.put('room',r) }
    })
  }
  async webSocketError(ws) { await this.webSocketClose(ws); ws.close(1011,'连接异常') }
  async alarm() {
    // Slow session queries never hold the room-state lock.
    const sockets = this.ctx.getWebSockets()
    await Promise.all(sockets.map(async ws => {
      try { if (!await this.validSession(ws.deserializeAttachment())) ws.close(4003,'登录已失效') }
      catch { ws.close(4003,'无法校验登录') }
    }))
    await this.ctx.blockConcurrencyWhile(async () => {
      const room = await this.ctx.storage.get('room')
      if (!room) return
      if (room.status !== 'active' || Date.now() >= room.expiresAt) return this.finish(room)
      const now = Date.now()
      const online = new Set(this.ctx.getWebSockets().filter(s => s.readyState === 1).map(s => s.deserializeAttachment().member))
      const before = room.members.length
      const previousMembers = room.members.map(m => m.id)
      const previousLeader = room.leaderMemberId
      for (const m of room.members) {
        if (online.has(m.id)) { m.lastSeenAt = now; delete m.disconnectedAt }
        else m.disconnectedAt ||= m.lastSeenAt || now
      }
      // Keep the leader while an empty room waits for reconnection.
      room.members = room.members.filter(m => online.has(m.id) || now - m.disconnectedAt < 90000 || m.id === room.leaderMemberId && !online.size)
      const leader = room.members.find(m => m.id === room.leaderMemberId)
      if (!online.has(room.leaderMemberId) && online.size && (!leader || now - leader.disconnectedAt >= 90000)) room.leaderMemberId = room.members.find(m => online.has(m.id)).id
      if (!online.size) {
        room.emptySince ||= now
        if (now - room.emptySince >= 600000) return this.finish(room)
      } else delete room.emptySince
      const changed = before !== room.members.length || previousLeader !== room.leaderMemberId
      if (changed) room.stateVersion++
      await this.ctx.storage.put('room',room)
      this.broadcast(room)
      for (const [key, ticket] of await this.ctx.storage.list({prefix:'ticket:'})) if (ticket.expiresAt <= now) await this.ctx.storage.delete(key)
      await this.ctx.storage.setAlarm(Math.min(now + 30000,room.expiresAt))
      try {
        await this.db.batch([
          this.snapshot(room),
          ...previousMembers.filter(id => !room.members.some(m => m.id === id)).map(id => this.db.prepare('DELETE FROM watch_room_members WHERE room_id=? AND member_id=?').bind(room.roomId,id)),
          ...(changed ? [this.db.prepare("UPDATE watch_room_members SET role=CASE WHEN member_id=? THEN 'owner' ELSE 'viewer' END WHERE room_id=?").bind(room.leaderMemberId,room.roomId)] : []),
        ])
      }
      catch (error) {
        await this.ctx.storage.setAlarm(Math.min(Date.now() + 30000, room.expiresAt))
        console.error('Room snapshot failed')
      }
    })
  }
}
export default {
  async fetch(request, env) {
    const id = new URL(request.url).pathname.split('/')[1]
    if (!/^[a-f0-9]{32}$/.test(id)) return fail('无效房间',404)
    if (!request.headers.get('x-member') && new URL(request.url).pathname.split('/')[2] !== 'socket') return fail('无效房间',404)
    return env.WATCH_ROOM.get(env.WATCH_ROOM.idFromName(id)).fetch(request)
  },
}

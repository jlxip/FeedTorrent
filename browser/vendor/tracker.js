import Debug from 'debug'
import Peer from '@thaunknown/simple-peer/lite.js'
import Socket from '@thaunknown/simple-websocket'
import { arr2text, arr2hex, hex2bin, bin2hex, randomBytes } from 'uint8-util'

import common from '../common.js'
import Tracker from './tracker.js'

const debug = Debug('bittorrent-tracker:websocket-tracker')

// Use a socket pool, so tracker clients share WebSocket objects for the same server.
// In practice, WebSockets are pretty slow to establish, so this gives a nice performance
// boost, and saves browser resources.
const socketPool = {}

const RECONNECT_MINIMUM = 10 * 1000
const RECONNECT_MAXIMUM = 60 * 60 * 1000
const RECONNECT_VARIANCE = 5 * 60 * 1000
const OFFER_TIMEOUT = 50 * 1000
const DISCOVERY_FANOUT = 3
const DHT_CONTROL_OFFER_TIMEOUT = 10 * 1000
const MAX_RTC_PEERS = 12
const MAX_INITIATORS = MAX_RTC_PEERS - 2
// RTC sockets belong to the whole page, not to an individual torrent. WebKit
// evicts established sockets at 256; several torrents must not multiply budgets.
const rtcPeers = new Set()
const waitingTrackers = new Set()
const FAILED_PEER_COOLDOWN = 15 * 1000
// Tracker URLs share failure and ownership state within one torrent.
// Only the RTC resource cap spans different clients and publications.
const discoveryPools = new WeakMap()

const prepared = new Map()

function releasePeer (peer) {
  rtcPeers.delete(peer)
  const waiting = [...waitingTrackers]
  waitingTrackers.clear()
  for (const tracker of waiting) tracker._queueDiscovery()
}

// A local offer has no torrent, tracker or remote peer yet. Only use spare
// capacity during cold discovery and charge it until the actual close event.
export function prepareOffers (config, signal, catalog = false) {
  if (signal?.aborted || !config?.iceServers?.length || waitingTrackers.size ||
      prepared.size || rtcPeers.size !== (catalog ? 2 : 0)) return noop

  const batch = new Set()
  const cancel = () => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    for (const peer of batch) {
      prepared.delete(peer)
      peer.destroy()
    }
  }
  const timer = setTimeout(cancel, 1000)
  signal?.addEventListener('abort', cancel, {once: true})
  const key = JSON.stringify(config)
  const count = catalog ? MAX_INITIATORS - rtcPeers.size : DISCOVERY_FANOUT
  for (let i = 0; i < count; ++i) {
    let peer
    try {
      peer = new Peer({initiator: true, config, trickle: false, earlySignal: true, holdOffer: true})
    } catch { break }
    const take = () => {
      peer.off('close', closed)
      peer.off('error', noop)
      prepared.delete(peer)
      batch.delete(peer)
      if (!batch.size) cancel()
      return peer
    }
    const closed = () => {
      take()
      releasePeer(peer)
    }
    peer.once('error', noop)
    peer.once('close', closed)
    rtcPeers.add(peer)
    batch.add(peer)
    prepared.set(peer, {key, take, cancel})
  }
  return cancel
}

function claimOffer (opts) {
  if (!prepared.size || !opts.initiator || !opts.earlySignal || opts.wrtc) return
  const key = JSON.stringify(opts.config)
  for (const [peer, offer] of prepared) {
    if (offer.key === key && !peer.destroyed) return offer.take()
  }
}

class WebSocketTracker extends Tracker {
  constructor (client, announceUrl) {
    super(client, announceUrl)
    debug('new websocket tracker %s', announceUrl)

    this.peers = {} // peers (offer id -> peer)
    this.socket = null

    this.reconnecting = false
    this.retries = 0
    this.reconnectTimer = null
    this._stopped = false
    this._recoveryAttempts = 0
    if (!discoveryPools.has(client)) discoveryPools.set(client, {
      pending: new Set(), connected: new Set(), failed: new Map(), trackers: new Set()
    })
    this._discovery = discoveryPools.get(client)
    this._discovery.trackers.add(this)

    // Simple boolean flag to track whether the socket has received data from
    // the websocket server since the last time socket.send() was called.
    this.expectingResponse = false

    this._openSocket()
  }

  announce (opts, recovery = false) {
    if (this.destroyed || this.reconnecting) return
    if (!this.socket.connected) {
      this.socket.once('connect', () => {
        this.announce(opts, recovery)
      })
      return
    }

    const { dhtControl, dhtSearching, ...announceOpts } = opts
    this._dhtControl = dhtControl === true
    this._lastAnnounceLeft = opts.left
    const params = Object.assign({}, announceOpts, {
      action: 'announce',
      info_hash: this.client._infoHashBinary,
      peer_id: this.client._peerIdBinary
    })
    if (this._trackerId) params.trackerid = this._trackerId

    if (opts.event === 'stopped' || opts.event === 'completed') {
      // Don't include offers with 'stopped' or 'completed' event
      this._send(params)
    } else {
      // Once connected, keep looking for additional peers without filling
      // the page with unanswered offers to peers we already have.
      const outstanding = Object.keys(this.peers).length
      // DHT verification needs a second provider even after one wire works.
      const limit = this._dhtControl
        ? (dhtSearching ? Math.max(0, DISCOVERY_FANOUT - outstanding) : 0)
        : this._discovery.connected.size ? (outstanding ? 0 : 1) : 5
      const numwant = Math.min(opts.numwant, limit)

      this._generateOffers(numwant, (offers, capacityBlocked) => {
        if (recovery && capacityBlocked) this._recoveryAttempts = Math.max(0, this._recoveryAttempts - 1)
        params.numwant = offers.length
        params.offers = offers
        this._send(params)
      })
    }
  }

  scrape (opts) {
    if (this.destroyed || this.reconnecting) return
    if (!this.socket.connected) {
      this.socket.once('connect', () => {
        this.scrape(opts)
      })
      return
    }

    const infoHashes = (Array.isArray(opts.infoHash) && opts.infoHash.length > 0)
      ? opts.infoHash.map(infoHash => hex2bin(infoHash))
      : (opts.infoHash && hex2bin(opts.infoHash)) || this.client._infoHashBinary
    const params = {
      action: 'scrape',
      info_hash: infoHashes
    }

    this._send(params)
  }

  destroy (cb = noop) {
    // A disconnected tracker is already marked destroyed while its retry is
    // pending. Explicit shutdown must still cancel that retry permanently.
    this._stopped = true
    waitingTrackers.delete(this)
    this._discovery.trackers.delete(this)
    this.reconnecting = false
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this._destroySocket(cb)
  }

  _destroySocket (cb = noop) {
    if (this.destroyed) return cb(null)

    this.destroyed = true
    clearTimeout(this._recoveryTimer)
    this._recoveryTimer = null
    this._cancelEarlyFallback?.()
    this._cancelPeerDeliveries?.()

    clearInterval(this.interval)
    clearTimeout(this.reconnectTimer)

    // Destroy peers
    for (const peerId in this.peers) {
      const peer = this.peers[peerId]
      clearTimeout(peer.trackerTimeout)
      peer.destroy()
    }
    this.peers = null

    if (this.socket) {
      this.socket.removeListener('connect', this._onSocketConnectBound)
      this.socket.removeListener('data', this._onSocketDataBound)
      this.socket.removeListener('close', this._onSocketCloseBound)
      this.socket.removeListener('error', this._onSocketErrorBound)
      this.socket = null
    }

    this._onSocketConnectBound = null
    this._onSocketErrorBound = null
    this._onSocketDataBound = null
    this._onSocketCloseBound = null

    if (socketPool[this.announceUrl]) {
      socketPool[this.announceUrl].consumers -= 1
    }

    // Other instances are using the socket, so there's nothing left to do here
    if (socketPool[this.announceUrl].consumers > 0) return cb()

    let socket = socketPool[this.announceUrl]
    delete socketPool[this.announceUrl]
    socket.on('error', noop) // ignore all future errors
    socket.once('close', cb)

    let timeout

    // If there is no data response expected, destroy immediately.
    if (!this.expectingResponse) return destroyCleanup()

    // Otherwise, wait a short time for potential responses to come in from the
    // server, then force close the socket.
    timeout = setTimeout(destroyCleanup, common.DESTROY_TIMEOUT)

    // But, if a response comes from the server before the timeout fires, do cleanup
    // right away.
    socket.once('data', destroyCleanup)

    function destroyCleanup () {
      if (timeout) {
        clearTimeout(timeout)
        timeout = null
      }
      socket.removeListener('data', destroyCleanup)
      socket.destroy()
      socket = null
    }
  }

  _openSocket () {
    if (this._stopped) return
    this.destroyed = false

    if (!this.peers) this.peers = {}

    this._onSocketConnectBound = () => {
      this._onSocketConnect()
    }
    this._onSocketErrorBound = err => {
      this._onSocketError(err)
    }
    this._onSocketDataBound = data => {
      this._onSocketData(data)
    }
    this._onSocketCloseBound = () => {
      this._onSocketClose()
    }

    this.socket = socketPool[this.announceUrl]
    if (this.socket) {
      socketPool[this.announceUrl].consumers += 1
      if (this.socket.connected) {
        this._onSocketConnectBound()
      } else {
        // Every consumer must finish its own reconnect transition, including
        // those joining a shared socket before its handshake completes.
        this.socket.once('connect', this._onSocketConnectBound)
      }
    } else {
      const parsedUrl = new URL(this.announceUrl)
      let agent
      if (this.client._proxyOpts) {
        agent = parsedUrl.protocol === 'wss:' ? this.client._proxyOpts.httpsAgent : this.client._proxyOpts.httpAgent
        if (!agent && this.client._proxyOpts.socksProxy) {
          agent = this.client._proxyOpts.socksProxy
        }
      }
      this.socket = socketPool[this.announceUrl] = new Socket({ url: this.announceUrl, agent })
      this.socket.consumers = 1
      this.socket.once('connect', this._onSocketConnectBound)
    }

    this.socket.on('data', this._onSocketDataBound)
    this.socket.once('close', this._onSocketCloseBound)
    this.socket.once('error', this._onSocketErrorBound)
  }

  _onSocketConnect () {
    if (this.destroyed) return

    if (this.reconnecting) {
      this.reconnecting = false
      this.retries = 0
      this.announce(this.client._defaultAnnounceOpts())
    }
  }

  // Resume discovery after the page/network becomes available again. Keep an
  // in-flight handshake and established torrent wires; only expedite our retry.
  resume () {
    if (this._stopped) return
    if (this.socket?.connected) {
      if (this.reconnecting) this._onSocketConnect()
      else this.announce(this.client._defaultAnnounceOpts())
    } else if (this.destroyed && this.reconnecting) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
      this._openSocket()
    }
  }

  _onSocketData (data) {
    if (this.destroyed) return

    this.expectingResponse = false

    try {
      data = JSON.parse(arr2text(data))
    } catch (err) {
      this.client.emit('warning', new Error('Invalid tracker response'))
      return
    }

    if (data.action === 'announce') {
      this._onAnnounceResponse(data)
    } else if (data.action === 'scrape') {
      this._onScrapeResponse(data)
    } else {
      this._onSocketError(new Error(`invalid action in WS response: ${data.action}`))
    }
  }

  _onAnnounceResponse (data) {
    if (data.info_hash !== this.client._infoHashBinary) {
      debug(
        'ignoring websocket data from %s for %s (looking for %s: reused socket)',
        this.announceUrl, bin2hex(data.info_hash), this.client.infoHash
      )
      return
    }

    if (data.peer_id && data.peer_id === this.client._peerIdBinary) {
      // ignore offers/answers from this client
      return
    }

    debug(
      'received %s from %s for %s',
      JSON.stringify(data), this.announceUrl, this.client.infoHash
    )

    const failure = data['failure reason']
    if (failure) return this.client.emit('warning', new Error(failure))

    const warning = data['warning message']
    if (warning) this.client.emit('warning', new Error(warning))

    const interval = data.interval || data['min interval']
    if (interval) this.setInterval(interval * 1000)

    const trackerId = data['tracker id']
    if (trackerId) {
      // If absent, do not discard previous trackerId value
      this._trackerId = trackerId
    }

    if (data.complete != null) {
      const response = Object.assign({}, data, {
        announce: this.announceUrl,
        infoHash: bin2hex(data.info_hash)
      })
      this.client.emit('update', response)
    }

    // An ACK listing only this seed has no recipient for its outgoing offers.
    // Keeping those sockets until OFFER_TIMEOUT can starve other publications.
    if (this._lastAnnounceLeft === 0 && data.complete === 1 && data.incomplete === 0) {
      for (const pending of Object.values(this.peers || {})) {
        if (!pending.id) pending.destroy()
      }
    }

    let peer
    if (data.offer && data.peer_id) {
      // The torrent rejects duplicate wires only after SCTP connects. Repeated
      // offers can fill the page's RTC budget before that happens. Keep parallel
      // ICE paths available until one actually connects for this torrent.
      const id = bin2hex(data.peer_id)
      for (const live of this._discovery.connected) {
        if (live.id === id && !live.destroyed) return
      }
      debug('creating peer (from remote offer)')
      peer = this._createPeer()
      if (!peer || !this._acceptPeer(peer, id)) return
      peer.once('signal', answer => {
        const params = {
          action: 'announce',
          info_hash: this.client._infoHashBinary,
          peer_id: this.client._peerIdBinary,
          to_peer_id: data.peer_id,
          answer,
          offer_id: data.offer_id
        }
        if (this._trackerId) params.trackerid = this._trackerId
        this._send(params)
      })
      this._deliverPeerWhenConnected(peer)
      peer.signal(data.offer)
    }

    if (data.answer && data.peer_id) {
      const offerId = bin2hex(data.offer_id)
      peer = this.peers[offerId]
      if (peer) {
        clearTimeout(peer.trackerTimeout)
        peer.trackerTimeout = null
        delete this.peers[offerId]
        if (!this._acceptPeer(peer, bin2hex(data.peer_id))) return
        this._deliverPeerWhenConnected(peer)
        peer.signal(data.answer)
      } else {
        debug(`got unexpected answer: ${JSON.stringify(data.answer)}`)
      }
    }
  }

  _onScrapeResponse (data) {
    data = data.files || {}

    const keys = Object.keys(data)
    if (keys.length === 0) {
      this.client.emit('warning', new Error('invalid scrape response'))
      return
    }

    keys.forEach(infoHash => {
      // TODO: optionally handle data.flags.min_request_interval
      // (separate from announce interval)
      const response = Object.assign(data[infoHash], {
        announce: this.announceUrl,
        infoHash: bin2hex(infoHash)
      })
      this.client.emit('scrape', response)
    })
  }

  _onSocketClose () {
    if (this.destroyed) return
    this._destroySocket()
    this._startReconnectTimer()
  }

  _onSocketError (err) {
    if (this.destroyed) return
    this._destroySocket()
    // errors will often happen if a tracker is offline, so don't treat it as fatal
    this.client.emit('warning', err)
    this._startReconnectTimer()
  }

  _startReconnectTimer () {
    if (this._stopped) return
    const ms = Math.floor(Math.random() * RECONNECT_VARIANCE) + Math.min(Math.pow(2, this.retries) * RECONNECT_MINIMUM, RECONNECT_MAXIMUM)

    this.reconnecting = true
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.retries++
      this._openSocket()
    }, ms)
    if (this.reconnectTimer.unref) this.reconnectTimer.unref()

    debug('reconnecting socket in %s ms', ms)
  }

  _send (params) {
    if (this.destroyed) return
    this.expectingResponse = true
    const message = JSON.stringify(params)
    debug('send %s', message)
    this.socket.send(message)
  }

  _generateOffers (numwant, cb, options = {}) {
    const offers = []
    let pending = 0, generating = true, finished = false, capacityBlocked = false
    const checkDone = () => {
      if (!generating && !pending && !finished) {
        finished = true
        cb(offers, capacityBlocked)
      }
    }
    for (let i = 0; i < numwant; ++i) {
      const peer = this._createPeer({initiator: true, ...options})
      if (!peer) {
        capacityBlocked = i === 0
        break
      }
      const offerId = arr2hex(randomBytes(20))
      this.peers[offerId] = peer
      pending++
      let settled = false
      const complete = offer => {
        if (settled) return
        settled = true
        peer.off('signal', signal)
        peer.off('close', closed)
        if (offer) offers.push({offer, offer_id: hex2bin(offerId)})
        pending--
        checkDone()
      }
      const signal = offer => complete(offer)
      const closed = () => complete()
      peer.once('signal', signal)
      peer.once('close', closed)
      peer.once('close', () => {
        clearTimeout(peer.trackerTimeout)
        if (this.peers?.[offerId] === peer) delete this.peers[offerId]
      })
      peer.trackerTimeout = setTimeout(() => {
        if (this.peers?.[offerId] === peer) delete this.peers[offerId]
        peer.trackerTimeout = null
        peer.destroy()
      }, this._dhtControl ? DHT_CONTROL_OFFER_TIMEOUT : OFFER_TIMEOUT)
      peer.trackerTimeout.unref?.()
      peer.releaseOffer()
    }
    generating = false
    checkDone()
  }

  _acceptPeer (peer, id) {
    const failed = this._discovery.failed
    const now = Date.now()
    for (const [key, time] of failed) if (now - time >= FAILED_PEER_COOLDOWN) failed.delete(key)
    if (failed.has(id)) {
      peer.destroy()
      this._queueDiscovery()
      return false
    }
    peer.id = id
    return true
  }

  _queueDiscovery () {
    if (this.destroyed || this.reconnecting || this._stopped ||
        this._discovery.connected.size || this._recoveryTimer || this._recoveryAttempts >= 2) return
    this._recoveryTimer = setTimeout(() => {
      this._recoveryTimer = null
      if (this.destroyed || this.reconnecting || this._stopped || this._discovery.connected.size) return
      this._recoveryAttempts++
      this.announce({...this.client._defaultAnnounceOpts(), event: undefined, numwant: DISCOVERY_FANOUT}, true)
    }, 250)
    this._recoveryTimer.unref?.()
  }

  _deliverPeerWhenConnected (peer) {
    // Let SCTP complete before the torrent rejects a duplicate peer ID. Otherwise
    // the seed can retain an unanswered incoming negotiation until its timeout.
    if (this.destroyed || peer.destroyed) return
    if (peer.connected) return this.client.emit('peer', peer)
    this._pendingPeerDeliveries ??= new Map()
    if (this._pendingPeerDeliveries.has(peer)) return
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      peer.off('connect', deliver)
      peer.off('close', cleanup)
      this._pendingPeerDeliveries.delete(peer)
    }
    const deliver = () => {
      cleanup()
      if (!this.destroyed && !peer.destroyed) this.client.emit('peer', peer)
    }
    timer = setTimeout(() => {cleanup();peer.destroy()}, OFFER_TIMEOUT)
    timer.unref?.()
    this._pendingPeerDeliveries.set(peer, cleanup)
    peer.once('connect', deliver)
    peer.once('close', cleanup)
  }

  _cancelPeerDeliveries () {
    for (const [peer, cleanup] of this._pendingPeerDeliveries || []) {
      cleanup()
      peer.destroy()
    }
  }

  _armEarlyFallback (fast) {
    if (this.destroyed || this._earlyFallbackJob || this._earlyFallbackUsed) return
    let timer
    const cancel = () => {
      clearTimeout(timer)
      fast.off('connect', cancel)
      if (this._earlyFallbackJob?.cancel === cancel) this._earlyFallbackJob = null
    }
    const start = () => {
      cancel()
      if (fast.connected || this._discovery?.connected.size || this.destroyed || this.reconnecting || !this.socket?.connected) return
      this._earlyFallbackUsed = true
      this._ordinaryBackup()
    }
    timer = setTimeout(start, 1500)
    timer.unref?.()
    this._earlyFallbackJob = {cancel}
    fast.once('connect', cancel)
  }

  _cancelEarlyFallback () {
    this._earlyFallbackJob?.cancel()
  }

  _ordinaryBackup () {
    if (this.destroyed || !this.socket?.connected) return
    this._generateOffers(DISCOVERY_FANOUT, offers => {
      if (!offers.length || this.destroyed || !this.socket?.connected) return
      const params = {action: 'announce', info_hash: this.client._infoHashBinary,
        peer_id: this.client._peerIdBinary, numwant: offers.length, offers}
      if (this._trackerId) params.trackerid = this._trackerId
      this._send(params)
    }, {earlySignal: false})
  }

  _createPeer (opts) {
    const self = this
    const pool = this._discovery
    // Leave room for incoming offers from another peer instead of allowing
    // unanswered outgoing offers to occupy every negotiation slot.
    const limit = opts?.initiator ? MAX_INITIATORS : MAX_RTC_PEERS
    opts = Object.assign({
      trickle: false,
      earlySignal: !this._earlyFallbackUsed,
      config: self.client._rtcConfig,
      wrtc: self.client._wrtc
    }, opts)

    const ready = claimOffer(opts)
    if (!ready && rtcPeers.size >= limit) {
      waitingTrackers.add(this)
      for (const offer of prepared.values()) offer.cancel()
      return null
    }
    const peer = ready || new Peer(opts)
    rtcPeers.add(peer)
    pool.pending.add(peer)
    let connected = false
    peer.once('close', () => {
      pool.pending.delete(peer)
      pool.connected.delete(peer)
      // Once the last working connection is lost, old unanswered offers must
      // not occupy the entire negotiation budget until their 50s timeout.
      if (connected && !pool.connected.size) {
        for (const pending of [...pool.pending]) pending.destroy()
      }
      // A component blocked by another torrent's budget needs a new announce
      // when capacity returns, rather than waiting for its tracker interval.
      releasePeer(peer)
      if (this.destroyed || this._stopped) return
      if (!connected && peer.id) {
        pool.failed.delete(peer.id)
        pool.failed.set(peer.id, Date.now())
        if (pool.failed.size > 64) pool.failed.delete(pool.failed.keys().next().value)
      }
      this._queueDiscovery()
    })
    if (opts.earlySignal) peer.once('earlySignal', () => this._armEarlyFallback(peer))

    peer.once('error', onError)
    peer.once('connect', onConnect)

    return peer

    // Handle peer 'error' events that are fired *before* the peer is emitted in
    // a 'peer' event.
    function onError (err) {
      self.client.emit('warning', new Error(`Connection error: ${err.message}`))
      peer.destroy()
    }

    // Once the peer is emitted in a 'peer' event, then it's the consumer's
    // responsibility to listen for errors, so the listeners are removed here.
    function onConnect () {
      connected = true
      pool.pending.delete(peer)
      pool.connected.add(peer)
      // Once a route works, unanswered outgoing offers only hold sockets and
      // delay other components. Keep identified negotiations and incoming offers.
      for (const pending of [...pool.pending]) {
        if (pending.initiator && !pending.id && (!self._dhtControl || pool.connected.size >= 2))
          pending.destroy()
      }
      pool.failed.delete(peer.id)
      for (const tracker of pool.trackers) {
        waitingTrackers.delete(tracker)
        clearTimeout(tracker._recoveryTimer)
        tracker._recoveryTimer = null
        tracker._recoveryAttempts = 0
        tracker._cancelEarlyFallback()
      }
      peer.removeListener('error', onError)
      peer.removeListener('connect', onConnect)
    }
  }
}

WebSocketTracker.prototype.DEFAULT_ANNOUNCE_INTERVAL = 30 * 1000 // 30 seconds
// Normally this shouldn't be accessed but is occasionally useful
WebSocketTracker._socketPool = socketPool

function noop () {}

export default WebSocketTracker

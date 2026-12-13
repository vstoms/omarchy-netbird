const assert = require("assert")
const fs = require("fs")
const path = require("path")
const Model = require("../Model.js")

// The five-minute retry limit must never shorten the configured interval.
for (const seconds of [5, 30, 299, 300, 301, 900, 3600]) {
  assert.strictEqual(Model.pollIntervalSec(seconds, 0), seconds)
  assert.strictEqual(Model.pollIntervalSec(seconds, 6), Math.max(seconds, 300))
}
assert.deepStrictEqual([0, 1, 2, 3, 4, 0].map(n => Model.pollIntervalSec(30, n)),
  [30, 60, 120, 240, 300, 30])
assert.strictEqual(Model.pollIntervalSec(3600, 1), 3600)

function directProperties(source, declarationPattern) {
  const lines = source.split("\n")
  const declarations = []

  for (let i = 0; i < lines.length; i++) {
    if (!declarationPattern.test(lines[i])) continue
    let depth = 0
    const properties = []

    for (let j = i; j < lines.length; j++) {
      if (j > i && depth === 1) properties.push(lines[j].trim())
      depth += (lines[j].match(/\{/g) || []).length
      depth -= (lines[j].match(/\}/g) || []).length
      if (j > i && depth === 0) break
    }
    declarations.push({ line: i + 1, properties })
  }

  return declarations
}

assert.strictEqual(Model.stripCidr("100.85.1.2/16"), "100.85.1.2")
assert.strictEqual(Model.hostname("laptop.example.net", "100.1.2.3"), "laptop")

const parsed = Model.parseStatus(JSON.stringify({
  daemonStatus: "Connected",
  management: { connected: true },
  signal: { connected: true },
  netbirdIp: "100.85.118.182/16",
  fqdn: "desktop.example.net",
  profileName: "default",
  relays: {
    total: 3,
    available: 2,
    details: [
      { uri: "stun:stun.netbird.io:443", available: true, error: "" },
      { uri: "rels://relay-1.relay.netbird.io:443", available: true, error: "", transport: "ws" },
      { uri: "turns:turn.netbird.io:443?transport=tcp", available: false, error: "dial timeout" }
    ]
  },
  peers: {
    total: 3,
    connected: 1,
    details: [
      { fqdn: "offline.example.net", netbirdIp: "100.85.1.3", status: "Disconnected" },
      { fqdn: "busy.example.net", netbirdIp: "100.85.1.4", status: "Connecting", connectionType: "-" },
      { fqdn: "nas.example.net", netbirdIp: "100.85.1.2", status: "Connected", connectionType: "P2P", latency: 1500000 }
    ]
  }
}))

assert.strictEqual(parsed.ok, true)
assert.strictEqual(parsed.running, true)
assert.strictEqual(parsed.ip, "100.85.118.182")
assert.strictEqual(Model.formatLatency(1.5), "1.5 ms")
assert.strictEqual(Model.formatLatency(-1), "")

// Client-wide quantum-resistance mode is distinct from per-peer protection.
const quantumCases = [
  [{}, "Unknown"],
  [{ quantumResistance: false }, "Off"],
  [{ mlkemEnabled: false, mlkemStrict: true, quantumResistance: false }, "Off"],
  [{ quantumResistance: true, quantumResistancePermissive: false }, "Strict (Rosenpass)"],
  [{ quantumResistance: true, quantumResistancePermissive: true }, "Permissive (Rosenpass)"],
  [{ mlkemEnabled: false, quantumResistance: true }, "Strict (Rosenpass)"],
  [{ mlkemEnabled: true, mlkemStrict: false, quantumResistance: false }, "Permissive (ML-KEM)"],
  [{ mlkemEnabled: true, mlkemStrict: true }, "Strict (ML-KEM)"],
  [{ mlkemEnabled: true, mlkemStrict: false, quantumResistance: true }, "Permissive (ML-KEM)"]
]
for (const [settings, expected] of quantumCases) {
  assert.strictEqual(Model.quantumResistanceStatus(settings), expected)
  const status = Model.parseStatus(JSON.stringify(settings))
  assert.strictEqual(status.ok, true)
  assert.strictEqual(status.quantumResistanceStatus, expected)
}
const mixedProtection = Model.parseStatus(JSON.stringify({
  mlkemEnabled: true,
  mlkemStrict: false,
  peers: { details: [{ quantumResistance: true }, { quantumResistance: false }] }
}))
assert.strictEqual(mixedProtection.quantumResistanceStatus, "Permissive (ML-KEM)")
assert.deepStrictEqual(mixedProtection.peers.map(p => p.quantumResistance), [true, false])

// Peers sort connected → connecting → idle → disconnected.
assert.deepStrictEqual(parsed.peers.map(p => p.name), ["nas", "busy", "offline"])
assert.strictEqual(parsed.peers[0].latencyMs, 1.5)
assert.strictEqual(parsed.peers[0].state, "connected")
assert.strictEqual(parsed.peers[1].state, "connecting")
assert.strictEqual(parsed.peers[1].connecting, true)
assert.strictEqual(parsed.peers[1].connected, false)
assert.strictEqual(parsed.peers[2].state, "disconnected")
assert.strictEqual(parsed.peerConnecting, 1)

assert.strictEqual(Model.peerState("Idle"), "idle")
assert.strictEqual(Model.peerState(""), "disconnected")

// Peer detail fields.
const detailed = Model.normalizePeer({
  fqdn: "nas.example.net",
  netbirdIp: "100.85.1.2/16",
  publicKey: "KEY123",
  status: "Connected",
  connectionType: "Relayed",
  relayAddress: "rels://relay-1.relay.netbird.io:443",
  iceCandidateType: { local: "srflx", remote: "relay" },
  iceCandidateEndpoint: { local: "10.0.0.1:51820", remote: "10.0.0.2:51820" },
  lastWireguardHandshake: "2026-08-15T12:00:00Z",
  transferReceived: 1536, transferSent: 2097152,
  networks: ["10.0.0.5/32"]
})
assert.strictEqual(detailed.key, "nas.example.net")
assert.strictEqual(detailed.publicKey, "KEY123")
assert.strictEqual(detailed.iceLocal, "srflx")
assert.strictEqual(detailed.iceRemote, "relay")
assert.strictEqual(detailed.endpointLocal, "10.0.0.1:51820")
assert.strictEqual(detailed.lastHandshake, "2026-08-15T12:00:00Z")

// A peer that never completed a handshake reports the Go zero time.
const neverShook = Model.normalizePeer({ lastWireguardHandshake: "0001-01-01T00:00:00Z" })
assert.strictEqual(neverShook.lastHandshake, "")
assert.strictEqual(Model.formatRelativeTime(neverShook.lastHandshake), "never")

// Byte and time formatting.
assert.strictEqual(Model.formatBytes(0), "0 B")
assert.strictEqual(Model.formatBytes(512), "512 B")
assert.strictEqual(Model.formatBytes(1536), "1.5 KB")
assert.strictEqual(Model.formatBytes(2097152), "2.0 MB")
assert.strictEqual(Model.formatBytes(1024 * 1024 * 150), "150 MB")

const base = Date.parse("2026-08-15T12:00:00Z")
const ago = (ms) => Model.formatRelativeTime("2026-08-15T12:00:00Z", base + ms)
assert.strictEqual(ago(2000), "just now")
assert.strictEqual(ago(30000), "30 seconds ago")
assert.strictEqual(ago(60000), "1 minute ago")
assert.strictEqual(ago(3600000), "1 hour ago")
assert.strictEqual(ago(90 * 60000), "1 hour ago")
assert.strictEqual(ago(48 * 3600000), "2 days ago")
// Clock skew must not produce "-3 seconds ago".
assert.strictEqual(ago(-5000), "just now")
assert.strictEqual(Model.formatRelativeTime("nonsense"), "")

// The "why is this relayed?" sentence.
assert.strictEqual(Model.candidateLabel("host"), "local network")
assert.strictEqual(Model.candidateLabel("relay"), "TURN relay")
assert.strictEqual(Model.candidateLabel(""), "")
assert.strictEqual(Model.candidatePair(detailed), "STUN reflexive \u2192 TURN relay")
assert.strictEqual(
  Model.connectionSummary(detailed),
  "Relayed via relay-1.relay.netbird.io (STUN reflexive \u2192 TURN relay)")

const direct = Model.normalizePeer({
  fqdn: "a.example.net", status: "Connected", connectionType: "P2P",
  iceCandidateType: { local: "host", remote: "host" }
})
assert.strictEqual(Model.connectionSummary(direct), "Direct peer-to-peer over local network")
assert.strictEqual(Model.connectionSummary(Model.normalizePeer({ status: "Connecting" })), "Negotiating a connection…")
assert.strictEqual(Model.connectionSummary(Model.normalizePeer({ status: "Disconnected" })), "Not connected")
assert.strictEqual(Model.connectionSummary(null), "")

// Search: matches name, IP, connection type and routed networks; multiple
// terms must all match.
assert.strictEqual(Model.matchesPeerQuery(detailed, ""), true)
assert.strictEqual(Model.matchesPeerQuery(detailed, "nas"), true)
assert.strictEqual(Model.matchesPeerQuery(detailed, "NAS"), true)
assert.strictEqual(Model.matchesPeerQuery(detailed, "100.85"), true)
assert.strictEqual(Model.matchesPeerQuery(detailed, "relayed"), true)
assert.strictEqual(Model.matchesPeerQuery(detailed, "10.0.0.5"), true)
assert.strictEqual(Model.matchesPeerQuery(detailed, "nas relayed"), true)
assert.strictEqual(Model.matchesPeerQuery(detailed, "nas p2p"), false)
assert.strictEqual(Model.matchesPeerQuery(detailed, "zzz"), false)

const pool = [detailed, direct, Model.normalizePeer({ fqdn: "off.example.net", status: "Disconnected" })]
assert.strictEqual(Model.filterPeers(pool, "", true).length, 3)
assert.strictEqual(Model.filterPeers(pool, "", false).length, 2)
assert.strictEqual(Model.filterPeers(pool, "off", true).length, 1)
assert.strictEqual(Model.filterPeers(pool, "off", false).length, 0)
const connectingPeer = Model.normalizePeer({ fqdn: "busy.example.net", status: "Connecting" })
assert.strictEqual(Model.filterPeers([connectingPeer], "", false).length, 1)
assert.strictEqual(Model.filterPeers(null, "x", true).length, 0)

// Favorites follow a peer across renames and fall back to its row key on older clients.
const offline = pool[2]
const pinned = Model.toggleFavorite([], detailed)
const favorites = Model.toggleFavorite(pinned, offline)
assert.deepStrictEqual(pinned, ["KEY123"])
assert.deepStrictEqual(favorites, ["KEY123", offline.key])
assert.deepStrictEqual(Model.toggleFavorite(favorites, offline), pinned)
assert.deepStrictEqual(Model.toggleFavorite([], neverShook), [])
const renamed = Model.normalizePeer({ fqdn: "new.example.net", publicKey: "KEY123" })
assert.deepStrictEqual(Model.filterPeers([renamed], "", true, "All", pinned, true), [renamed])

// Preserve the input order within each group and intersect filters with search.
const mixed = [direct, detailed, connectingPeer, offline]
const filtered = (filter, only = false, query = "", showOffline = true) =>
  Model.filterPeers(mixed, query, showOffline, filter, favorites, only)
assert.deepStrictEqual(filtered("All"), [detailed, offline, direct, connectingPeer])
assert.deepStrictEqual(filtered("All", true), [detailed, offline])
assert.deepStrictEqual(filtered("All", true, "", false), [detailed])
assert.deepStrictEqual(filtered("Connected"), [detailed, direct])
assert.deepStrictEqual(filtered("Offline"), [offline])
assert.deepStrictEqual(filtered("Direct"), [direct])
assert.deepStrictEqual(filtered("Direct", true), [])
assert.deepStrictEqual(filtered("Relayed", true, "nas"), [detailed])
assert.deepStrictEqual(filtered("Relayed", true, "off"), [])
assert.deepStrictEqual(filtered("All", false, "Connected"), [detailed, direct])
assert.deepStrictEqual(filtered("Offline", false, "connected"), [])
assert.deepStrictEqual(filtered("All", true, "  NAS   CONNECTED "), [detailed])
assert.deepStrictEqual(filtered("All", true, "disconnected"), [offline])
assert.deepStrictEqual(filtered("All", false, "connecting"), [connectingPeer])
const idlePeer = Model.normalizePeer({ fqdn: "connected-lab.example.net", status: "Idle" })
assert.strictEqual(Model.matchesPeerQuery(idlePeer, "connected"), false)
assert.strictEqual(Model.matchesPeerQuery(idlePeer, "idle connected-lab"), true)
assert.deepStrictEqual(Model.filterPeers([...mixed, idlePeer], "offline", true), [offline, idlePeer])
assert.deepStrictEqual(Model.filterPeers(mixed, "", true, "All", [], true), [])

// A refreshed row can move, change name and IP, vanish, or return. A different
// machine taking its old name and position must never inherit the selection.
const selectedKey = Model.favoriteKey(detailed)
const replacement = Model.normalizePeer({ fqdn: detailed.fqdn, publicKey: "OTHER" })
assert.strictEqual(Model.peerIndexForKey([direct, detailed], selectedKey), 1)
assert.strictEqual(Model.peerIndexForKey([renamed, replacement], selectedKey), 0)
assert.strictEqual(Model.peerIndexForKey([direct, replacement], selectedKey), -1)
assert.strictEqual(Model.peerIndexForKey([], selectedKey), -1)
assert.strictEqual(Model.peerIndexForKey([replacement, direct, renamed], selectedKey), 2)
assert.strictEqual(Model.peerIndexForKey(filtered("All"), Model.favoriteKey(direct)), 2)
assert.strictEqual(Model.peerIndexForKey(filtered("Offline"), selectedKey), -1)
assert.strictEqual(Model.peerIndexForKey([neverShook], ""), -1)

// Relays: unavailable ones sort first so failures are visible without scrolling.
assert.strictEqual(parsed.relayTotal, 3)
assert.strictEqual(parsed.relayAvailable, 2)
assert.strictEqual(parsed.relays[0].name, "turn.netbird.io")
assert.strictEqual(parsed.relays[0].available, false)
assert.strictEqual(parsed.relays[0].error, "dial timeout")
assert.strictEqual(parsed.relays[0].scheme, "turns")
assert.strictEqual(Model.relayName("rels://relay-1.relay.netbird.io:443"), "relay-1.relay.netbird.io")
assert.strictEqual(Model.relayName("stun:stun.netbird.io:5555"), "stun.netbird.io")

// Status output without a relays block must not break older daemons.
const noRelays = Model.parseStatus(JSON.stringify({ daemonStatus: "Connected", management: { connected: true } }))
assert.strictEqual(noRelays.relayTotal, 0)
assert.deepStrictEqual(noRelays.relays, [])

assert.strictEqual(parsed.state, "connected")
assert.strictEqual(parsed.needsLogin, false)
assert.strictEqual(parsed.statusText, "Connected")

// Daemon down.
const down = Model.parseStatus("")
assert.strictEqual(down.ok, false)
assert.strictEqual(down.message, "Disconnected")
assert.strictEqual(Model.parseStatus("not json").ok, false)

// Lifecycle states: every one of these used to collapse into "Disconnected".
for (const [raw, state] of [
  ["Connected", "connected"],
  ["Connecting", "connecting"],
  ["Idle", "idle"],
  ["NeedsLogin", "needsLogin"],
  ["LoginFailed", "loginFailed"],
  ["SessionExpired", "sessionExpired"],
  ["", "unknown"]
]) assert.strictEqual(Model.daemonState(raw), state, raw)

assert.strictEqual(Model.needsLoginState("needsLogin"), true)
assert.strictEqual(Model.needsLoginState("sessionExpired"), true)
assert.strictEqual(Model.needsLoginState("loginFailed"), true)
assert.strictEqual(Model.needsLoginState("idle"), false)
assert.strictEqual(Model.stateLabel("daemonDown"), "Daemon not running")
assert.notStrictEqual(Model.stateHint("needsLogin"), "")
assert.strictEqual(Model.stateHint("connected"), "")

const needsLogin = Model.parseStatus(JSON.stringify({
  daemonStatus: "NeedsLogin",
  management: { connected: false },
  signal: { connected: false },
  peers: { total: 0, connected: 0, details: [] }
}))
assert.strictEqual(needsLogin.ok, true)
assert.strictEqual(needsLogin.running, false)
assert.strictEqual(needsLogin.state, "needsLogin")
assert.strictEqual(needsLogin.needsLogin, true)
assert.strictEqual(needsLogin.statusText, "Login required")
assert.notStrictEqual(needsLogin.hint, "")

// A daemon reporting Connecting must not read as connected just because
// management is up.
const connectingDaemon = Model.parseStatus(JSON.stringify({
  daemonStatus: "Connecting",
  management: { connected: true },
  peers: { total: 0, connected: 0, details: [] }
}))
assert.strictEqual(connectingDaemon.state, "connecting")
assert.strictEqual(connectingDaemon.connecting, true)
assert.strictEqual(connectingDaemon.running, false)

// Daemons too old to report daemonStatus fall back to the management link.
const legacy = Model.parseStatus(JSON.stringify({
  management: { connected: true },
  peers: { total: 0, connected: 0, details: [] }
}))
assert.strictEqual(legacy.state, "connected")
assert.strictEqual(legacy.running, true)

// An unreachable daemon: `timeout` kills the call (124), or the CLI prints
// its gRPC dial error while retrying.
assert.strictEqual(Model.daemonUnreachable(124, ""), true)
assert.strictEqual(Model.daemonUnreachable(137, ""), true)
assert.strictEqual(Model.daemonUnreachable(1, 'dial unix /var/run/netbird.sock: connect: no such file or directory'), true)
assert.strictEqual(Model.daemonUnreachable(1, "failed to connect to daemon error"), true)
assert.strictEqual(Model.daemonUnreachable(1, "some other failure"), false)
assert.strictEqual(Model.daemonUnreachable(0, ""), false)

// SSO prompt parsing, in both the browser and --no-browser wordings.
const prompt = Model.parseLoginPrompt(
  "Please do the SSO login in your browser. \n" +
  "If your browser didn't open automatically, use this URL to log in:\n\n" +
  "https://login.example.com/activate?user_code=ABCD-EFGH and enter the code ABCD-EFGH to authenticate.")
assert.strictEqual(prompt.url, "https://login.example.com/activate?user_code=ABCD-EFGH")
assert.strictEqual(prompt.code, "ABCD-EFGH")

const noCode = Model.parseLoginPrompt("Use this URL to log in:\n\nhttps://login.example.com/device ")
assert.strictEqual(noCode.url, "https://login.example.com/device")
assert.strictEqual(noCode.code, "")
assert.deepStrictEqual(Model.parseLoginPrompt("Connecting to management..."), { url: "", code: "" })

assert.strictEqual(Model.versionMismatch("0.77.0", "0.76.3"), true)
assert.strictEqual(Model.versionMismatch("0.77.0", "0.77.0"), false)
assert.strictEqual(Model.versionMismatch("", "0.77.0"), false)
assert.strictEqual(parsed.versionMismatch, false)

// `netbird networks list` is text-only; parse both resource shapes.
const networks = Model.parseNetworks([
  "Available Networks:",
  "",
  "  - ID: Proxy",
  "    Network: 10.0.0.172/32",
  "    Status: Selected",
  "",
  "  - ID: Office",
  "    Domains: example.com, www.example.com",
  "    Status: Not Selected",
  "    Resolved IPs:",
  "      [example.com]: 93.184.216.34, 93.184.216.35",
  "",
  "  - ID: Lab",
  "    Domains: lab.example.com",
  "    Status: Selected",
  "    Resolved IPs: -",
  ""
].join("\n"))

assert.strictEqual(networks.ok, true)
assert.strictEqual(networks.networks.length, 3)
assert.strictEqual(networks.networks[0].id, "Proxy")
assert.strictEqual(networks.networks[0].range, "10.0.0.172/32")
assert.strictEqual(networks.networks[0].selected, true)
assert.deepStrictEqual(networks.networks[1].domains, ["example.com", "www.example.com"])
assert.strictEqual(networks.networks[1].selected, false)
assert.strictEqual(networks.networks[1].resolvedIps[0].domain, "example.com")
assert.deepStrictEqual(networks.networks[1].resolvedIps[0].ips, ["93.184.216.34", "93.184.216.35"])
assert.deepStrictEqual(networks.networks[2].resolvedIps, [])
assert.strictEqual(Model.selectedNetworkCount(networks.networks), 2)
assert.strictEqual(Model.networkSubtitle(networks.networks[0]), "10.0.0.172/32")
assert.strictEqual(Model.networkSubtitle(networks.networks[1]), "example.com, www.example.com")

assert.deepStrictEqual(Model.networkAddresses(networks.networks[0]), [
  { label: "CIDR", address: "10.0.0.172/32" }
])
assert.deepStrictEqual(Model.networkAddresses(networks.networks[1]), [
  { label: "example.com", address: "93.184.216.34" },
  { label: "", address: "93.184.216.35" },
  { label: "www.example.com", address: "" }
])
assert.deepStrictEqual(Model.networkAddresses(networks.networks[2]), [
  { label: "lab.example.com", address: "" }
])
const wildcard = Model.parseNetworks([
  "Available Networks:", "- ID: Sites", "Domains: *.example.org",
  "Resolved IPs:", "[app.example.org]: 2001:db8::1", "[app.example.org]: 192.0.2.5"
].join("\n")).networks[0]
assert.deepStrictEqual(Model.networkAddresses(wildcard), [
  { label: "*.example.org", address: "" },
  { label: "app.example.org", address: "2001:db8::1" },
  { label: "", address: "192.0.2.5" }
])
assert.deepStrictEqual(wildcard.domains, ["*.example.org"])
assert.deepStrictEqual(Model.parseNetworks("No networks available.").networks, [])
assert.deepStrictEqual(Model.parseNetworks("").networks, [])
assert.strictEqual(Model.parseNetworks("Error: failed to list network: rpc error").ok, false)

// Keep operational values unchanged. The display boundary, rather than the
// parser, is responsible for making markup inert.
const markup = '<img src="http://localhost/internal"> & literal text'
const markupNetwork = Model.parseNetworks([
  "Available Networks:",
  "  - ID: " + markup,
  "    Status: Selected"
].join("\n"))
assert.strictEqual(markupNetwork.networks[0].id, markup)
assert.strictEqual(Model.normalizePeer({ fqdn: markup }).name, markup)

// QML Text defaults to AutoText, which can interpret process- or
// control-plane-derived markup. Every panel-owned Text must opt into inert
// rendering at the declaration, including reusable inline components.
const panelSource = fs.readFileSync(path.join(__dirname, "..", "Panel.qml"), "utf8")
const textDeclarations = directProperties(panelSource, /^\s*(?:component\s+\w+\s*:\s*)?Text\s*\{/)
assert.ok(textDeclarations.length > 0)
for (const declaration of textDeclarations) {
  assert.ok(
    declaration.properties.includes("textFormat: Text.PlainText"),
    `Text declaration at Panel.qml:${declaration.line} must use Text.PlainText`)
}
assert.match(panelSource, /PanelHero\s*\{[\s\S]*?\n\s*title:\s*"NetBird"/)
assert.match(
  panelSource,
  /PanelToolTip\s*\{\s*visible:\s*relayMouse\.containsMouse\s*text:\s*root\.relaysExpanded\s*\?\s*"Hide relay details"\s*:\s*"Show relay details"/)

console.log("Model tests passed")

/**
 * RFed (Reticulum Federation) ship-to-ship telemetry.
 *
 * RFed is a many-to-many *channel* messaging protocol built on top of LXMF,
 * carried by a federation node (see `RFed/SPEC.md`). Unlike the Sideband /
 * Columba crew-device telemetry handled in `inbound.js` — where the snapshot
 * arrives from a third-party LXMF client app in Sideband's wire format — the
 * **sender and receiver of RFed ship telemetry are both Signal K nodes running
 * this plugin**, so the snapshot can use a purpose-built, versioned format
 * instead of Sideband's packed sensors.
 *
 * The snapshot is a MessagePack map carried in the LXMF `FIELD_TELEMETRY`
 * (0x02) field, holding roughly what AIS broadcasts plus basic weather:
 *
 *   - `vessel` — static, AIS-like: name, MMSI, callsign, ship type, draft,
 *     length, beam and a free-text destination.
 *   - `nav`    — dynamic, AIS-like: position, SOG, COG, true heading and the
 *     navigation state.
 *   - `env`    — weather: true wind speed/direction, barometric pressure,
 *     outside temperature and relative humidity.
 *
 * All numeric values travel in Signal K's canonical SI units (m/s, rad, Pa, K,
 * ratio), so no lossy unit conversion happens on the wire.
 *
 * Everything pure (the wire codec, the Signal K value mapping and the delta
 * builder) is free of Reticulum I/O and unit-tested in isolation; only
 * {@link setupRFed} and {@link makeShipTelemetryPublisher} touch the network,
 * through the {@link deps}-injected `RFedClient` so tests can fake it.
 *
 * The channel protocol is the RFed standard, version 3 (the upstream
 * `RFed/spec/RFed.md`): one link per device to the node's `rfed.link`
 * destination, hello-gated, with stamped posts whose ids derive from their
 * content.
 *
 * @file rfed.js
 */

const RNS = require("@reticulum/core");
const { LXMessage } = require("@reticulum/lxmf");
const { RFedClient, deliveryHashFor } = require("@reticulum/rfed");
const { FIELD_TELEMETRY } = require("./telemetry");
const { extractTelemetryField } = require("./telemetry");

/** Injected transport classes; tests swap these for fakes. */
const deps = {
  RFedClient,
  LXMessage,
  deliveryHashFor,
  MsgPack: RNS.MsgPack,
  fromHex: RNS.fromHex,
  toHex: RNS.toHex,
};

/** Wire-format schema version. Bump when the map shape changes incompatibly. */
const SCHEMA_VERSION = 1;

/** Length of a Reticulum destination hash in bytes (16). */
const DESTINATION_HASH_BYTES = 16;

/**
 * Default public RFed channel for Signal K vessels. The RFed spec recommends
 * public channels be prefixed `public.` so they are trivially distinguished
 * from `<hex>.<segments>` private channels; `signalk.vessels` names the
 * subject so any Signal K boat subscribing to it discovers every other.
 */
const DEFAULT_CHANNEL = "public.signalk.vessels";

/** Default cadence for draining the node's per-device queue (RFed §3.5). */
const DEFAULT_PULL_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Resolves the configured channel name, defaulting to the public Signal K
 * vessels channel. An empty/whitespace value falls back to the default; a
 * non-empty value is trimmed as-is (so a private `<hex>.foo` channel works).
 *
 * @param {unknown} raw
 * @returns {string}
 */
function effectiveChannel(raw) {
  if (typeof raw !== "string") {
    return DEFAULT_CHANNEL;
  }
  const name = raw.trim();
  return name || DEFAULT_CHANNEL;
}

/**
 * Returns the number when finite, otherwise `undefined` (so the caller can omit
 * the key). Used while building the wire document to avoid emitting `null`/
 * `NaN` values that would round-trip as noise.
 *
 * @param {unknown} n
 * @returns {number|undefined}
 */
function fin(n) {
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/**
 * Encodes a vessel telemetry snapshot into the versioned wire document
 * (MessagePack map), or `null` when there is nothing worth sending (neither
 * static vessel identity nor navigation data is present).
 *
 * Inputs are normalised readings in Signal K canonical units (decimal degrees,
 * m/s, rad, Pa, K, ratio, metres); absent readings are simply omitted.
 *
 * @param {object} [readings]
 * @returns {Uint8Array|null}
 */
function encodeShipTelemetry(readings) {
  const r = readings || {};
  /** @type {Record<string, any>} */
  const doc = {
    v: SCHEMA_VERSION,
    ts: Math.floor(Number(r.now) || Math.floor(Date.now() / 1000)),
  };

  const vessel = {};
  if (r.name) vessel.name = String(r.name);
  if (r.mmsi) vessel.mmsi = String(r.mmsi);
  if (r.callsign) vessel.callsign = String(r.callsign);
  if (Number.isFinite(r.shipType)) vessel.shipType = Math.trunc(r.shipType);
  if (r.destination) vessel.destination = String(r.destination);
  if (fin(r.draft) != null) vessel.draft = r.draft;
  if (fin(r.length) != null) vessel.length = r.length;
  if (fin(r.beam) != null) vessel.beam = r.beam;
  if (Object.keys(vessel).length) doc.vessel = vessel;

  const nav = {};
  if (fin(r.latitude) != null && fin(r.longitude) != null) {
    nav.lat = r.latitude;
    nav.lon = r.longitude;
  }
  if (fin(r.sog) != null) nav.sog = r.sog;
  if (fin(r.cog) != null) nav.cog = r.cog;
  if (fin(r.heading) != null) nav.heading = r.heading;
  if (r.status) nav.status = String(r.status);
  if (Object.keys(nav).length) doc.nav = nav;

  const env = {};
  if (fin(r.windSpeed) != null) env.windSpeed = r.windSpeed;
  if (fin(r.windDir) != null) env.windDir = r.windDir;
  if (fin(r.pressure) != null) env.pressure = r.pressure;
  if (fin(r.temp) != null) env.temp = r.temp;
  if (fin(r.humidity) != null) env.humidity = r.humidity;
  if (Object.keys(env).length) doc.env = env;

  // Worth publishing only when there is at least a vessel identity or a
  // navigation fix; weather-only snapshots are not useful on their own.
  if (!doc.vessel && !doc.nav) {
    return null;
  }
  return deps.MsgPack.encode(doc);
}

/**
 * Decodes a wire document back into the raw map, or `null` for absent /
 * malformed input. Forward-compatible: a future schema version's extra keys
 * are carried through unchanged (callers pick the keys they understand), and
 * an unknown top-level shape degrades to `null`.
 *
 * @param {Uint8Array|null|undefined} bytes
 * @returns {Record<string, any>|null}
 */
function decodeShipTelemetry(bytes) {
  if (!bytes) {
    return null;
  }
  let doc;
  try {
    doc = deps.MsgPack.decode(bytes);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return null;
  }
  return doc;
}

/**
 * Converts a decoded wire document into Signal K `{path, value}` entries in
 * canonical units. Because the wire carries SI units directly, this is a
 * straight path mapping — no unit arithmetic. Absent/invalid fields are
 * skipped, so a snapshot carrying only position yields only the navigation
 * paths.
 *
 * @param {Record<string, any>} doc
 * @returns {Array<{path:string, value:*}>}
 */
function shipTelemetryToValues(doc) {
  const values = [];
  if (!doc || typeof doc !== "object") {
    return values;
  }

  const v = doc.vessel || {};
  if (v.mmsi != null) values.push({ path: "mmsi", value: String(v.mmsi) });
  if (v.callsign) {
    values.push({
      path: "communication.callsignVhf",
      value: String(v.callsign),
    });
  }
  if (Number.isFinite(v.shipType)) {
    values.push({
      path: "design.aisShipType",
      value: { id: Math.trunc(v.shipType) },
    });
  }
  if (v.destination) {
    values.push({
      path: "navigation.destination.commonName",
      value: String(v.destination),
    });
  }
  if (fin(v.draft) != null) {
    values.push({ path: "design.draft.maximum", value: v.draft });
  }
  if (fin(v.length) != null) {
    values.push({ path: "design.length.overall", value: v.length });
  }
  if (fin(v.beam) != null) {
    values.push({ path: "design.beam", value: v.beam });
  }

  const n = doc.nav || {};
  if (fin(n.lat) != null && fin(n.lon) != null) {
    values.push({
      path: "navigation.position",
      value: { latitude: n.lat, longitude: n.lon },
    });
  }
  if (fin(n.sog) != null) {
    values.push({ path: "navigation.speedOverGround", value: n.sog });
  }
  if (fin(n.cog) != null) {
    values.push({ path: "navigation.courseOverGroundTrue", value: n.cog });
  }
  if (fin(n.heading) != null) {
    values.push({ path: "navigation.headingTrue", value: n.heading });
  }
  if (n.status) {
    values.push({ path: "navigation.state", value: String(n.status) });
  }

  const e = doc.env || {};
  if (fin(e.windSpeed) != null) {
    values.push({ path: "environment.wind.speedTrue", value: e.windSpeed });
  }
  if (fin(e.windDir) != null) {
    values.push({
      path: "environment.wind.directionTrue",
      value: e.windDir,
    });
  }
  if (fin(e.pressure) != null) {
    values.push({ path: "environment.outside.pressure", value: e.pressure });
  }
  if (fin(e.temp) != null) {
    values.push({
      path: "environment.outside.temperature",
      value: e.temp,
    });
  }
  if (fin(e.humidity) != null) {
    values.push({
      path: "environment.outside.relativeHumidity",
      value: e.humidity,
    });
  }

  return values;
}

/**
 * Builds the full Signal K delta (context + update) for one received ship
 * telemetry message, ready to pass to `app.handleMessage`.
 *
 * The vessel is keyed by its **MMSI** when the snapshot carries one
 * (`vessels.urn:mrn:imo:mmsi:<mmsi>` — Signal K's standard AIS vessel URN),
 * so a boat heard over the mesh merges with / overlays its real AIS target
 * instead of appearing as a duplicate. A snapshot with no MMSI falls back to
 * the sender's Reticulum identity hash (`vessels.urn:reticulum:identity:<hash>`),
 * so an unregistered boat still shows up as a distinct target. In both cases
 * the context is **never** `vessels.self`; the node's own published echo is
 * dropped outright by {@link handleInboundShipTelemetry} (compared by sender
 * identity hash), so received RFed telemetry can only ever update *other*
 * vessels. The update's `timestamp` is taken from the LXMF message's own send
 * time (not "now"), because an RFed snapshot may have crossed the mesh for
 * hours through store-and-forward and a fresher reading (e.g. real AIS)
 * should win in Signal K's source arbitration.
 *
 * A message whose signature did **not** validate is dropped outright (`null`),
 * so a forged sender public key can't inject a vessel target into Signal K on a
 * public channel. Returns `null` when the message carries no telemetry, the
 * sender identity is unknown, or the snapshot yields no Signal K values.
 *
 * @param {{message?:{timestamp?:number, fields?:Map<number, *>|Record<string, *>}, senderIdentity?:{identityHash?:Uint8Array}|null, sourceHash?:Uint8Array|null, signatureValid?:boolean}|null|undefined} rfedMessage
 * @returns {{context:string, name:string, updates:Array}|null}
 */
function buildShipTelemetryDelta(rfedMessage) {
  if (!rfedMessage) {
    return null;
  }
  // Reject unsigned/forged messages on the public channel.
  if (rfedMessage.signatureValid === false) {
    return null;
  }
  const message = rfedMessage.message;
  const doc = decodeShipTelemetry(
    extractTelemetryField(message && message.fields),
  );
  if (!doc) {
    return null;
  }
  const identityHashBytes =
    rfedMessage.senderIdentity && rfedMessage.senderIdentity.identityHash;
  if (!identityHashBytes) {
    return null;
  }
  const identityHex = deps.toHex(identityHashBytes);
  const mmsi = doc.vessel && doc.vessel.mmsi ? String(doc.vessel.mmsi) : null;
  // Prefer the MMSI-keyed context (Signal K's standard AIS vessel URN) so a
  // boat heard over the mesh merges with its real AIS target; fall back to
  // the identity-hash context when no MMSI is available. Either way this is
  // never vessels.self — the node's own echo is dropped by the orchestrator.
  const context = mmsi
    ? `vessels.urn:mrn:imo:mmsi:${mmsi}`
    : `vessels.urn:reticulum:identity:${identityHex}`;

  const values = shipTelemetryToValues(doc);
  if (values.length === 0) {
    return null;
  }

  const name = doc.vessel && doc.vessel.name;
  if (name) {
    values.push({ path: "", value: { name: String(name) } });
  }
  values.push({
    path: "communication.reticulum.identityHash",
    value: identityHex,
  });
  if (rfedMessage.sourceHash) {
    values.push({
      path: "communication.reticulum.lxmfDestination",
      value: deps.toHex(rfedMessage.sourceHash),
    });
  }

  // Stamp the update with the message's own send time so a stale store-and-
  // forward snapshot never overrides a fresher reading from another source.
  const ts = message && Number(message.timestamp);
  const timestamp = Number.isFinite(ts)
    ? new Date(ts * 1000).toISOString()
    : new Date().toISOString();

  return {
    context,
    name: name ? String(name) : mmsi || identityHex,
    updates: [
      {
        source: { label: "signalk-reticulum", src: identityHex },
        timestamp,
        values,
      },
    ],
  };
}

/**
 * Handles an inbound RFed ship telemetry message, decoding it and pushing the
 * resulting Signal K delta. Returns `true` when a delta was published.
 *
 * Gated by the `rfed.receive_telemetry` setting (off by default). Every signed message
 * on the subscribed channel is accepted — RFed is a public, many-to-many
 * channel, so any publishing boat is a legitimate vessel target (there is no
 * crew-style allow list). Unsigned/forged messages are dropped. The node's
 * own published echo is dropped too: when `selfIdentityHashHex` is supplied
 * and the sender's identity hash matches it, the message is ignored — this is
 * the strict guarantee that received RFed telemetry only ever updates *other*
 * vessels, never `vessels.self` (an MMSI-keyed context for our own MMSI would
 * alias self). A message from *another* publisher that nonetheless claims our
 * own MMSI is dropped too, so a spoofed/colliding MMSI can't redirect a
 * foreign vessel's readings onto us. Per-message failures are logged through
 * `app.debug` and never thrown.
 *
 * @param {{message?:{timestamp?:number, fields?:Map<number, *>|Record<string, *>}, senderIdentity?:{identityHash?:Uint8Array}|null, sourceHash?:Uint8Array|null, signatureValid?:boolean}|null|undefined} message
 * @param {{rfed?:{receive?:boolean}}|null|undefined} settings
 * @param {{handleMessage?:(id:string, delta:object)=>void, debug?:(...args:any[])=>void}|null|undefined} app
 * @param {string} [selfIdentityHashHex] - This node's own identity hash; a
 *   message whose sender identity matches it is ignored as a self-echo.
 * @param {string} [selfMmsi] - This node's own MMSI; a message whose snapshot
 *   carries it is ignored, so another publisher can't claim our MMSI.
 * @returns {boolean}
 */
function handleInboundShipTelemetry(
  message,
  settings,
  app,
  selfIdentityHashHex,
  selfMmsi,
) {
  const debug =
    app && typeof app.debug === "function" ? (msg) => app.debug(msg) : () => {};
  const error =
    app && typeof app.error === "function" ? (msg) => app.error(msg) : () => {};
  if (!message) {
    return false;
  }
  if (!settings || !settings.rfed || !settings.rfed.receive_telemetry) {
    return false;
  }
  if (message.signatureValid === false) {
    debug("Dropping inbound RFed ship telemetry: signature invalid");
    return false;
  }
  // Strict self-guard: never let the node's own published echo update Signal
  // K — an MMSI-keyed context for our own MMSI would alias vessels.self.
  const senderHashBytes =
    message.senderIdentity && message.senderIdentity.identityHash;
  if (
    selfIdentityHashHex &&
    senderHashBytes &&
    deps.toHex(senderHashBytes) === selfIdentityHashHex
  ) {
    debug("Ignoring own RFed telemetry echo");
    return false;
  }
  const delta = buildShipTelemetryDelta(message);
  if (!delta) {
    return false;
  }
  // A *different* publisher claiming our own MMSI would route its readings
  // onto the MMSI-keyed context that aliases vessels.self — drop it and log
  // the offender's identity so the operator can investigate/allow-list.
  if (selfMmsi && delta.context === `vessels.urn:mrn:imo:mmsi:${selfMmsi}`) {
    const offender =
      senderHashBytes != null ? deps.toHex(senderHashBytes) : "unknown";
    error(
      `RFed ship telemetry from ${offender} claims our own MMSI ` +
        `(${selfMmsi}); dropping to protect vessels.self`,
    );
    return false;
  }
  if (!app || typeof app.handleMessage !== "function") {
    return false;
  }
  try {
    app.handleMessage("signalk-reticulum", {
      context: delta.context,
      updates: delta.updates,
    });
    debug(`Populated ship telemetry for ${delta.name || delta.context}`);
    return true;
  } catch (e) {
    debug(`Failed to populate ship telemetry: ${e.message}`);
    return false;
  }
}

/**
 * Builds an async `publish(packedSnapshot)` callback that wraps the snapshot
 * bytes in an LXMF message (carried in `FIELD_TELEMETRY`, empty title/content)
 * and publishes it to the channel through the given RFed client.
 *
 * The LXMF `sourceHash`/`destinationHash` are left as placeholders because the
 * RFed client's `wrapChannelMessage` overwrites them with the correct
 * channel/sender `lxmf.delivery` hashes before signing — confusing the bare
 * identity hash for the `lxmf.delivery` destination hash is the classic rfed
 * bug (see the RFed standard). The client stamps the post itself at the cost
 * announced by the node (RFed §4.2).
 *
 * @param {object} client - An `RFedClient` (connected and helloed).
 * @param {string} channel - The channel name to publish on.
 * @returns {(packedTelemetry:Uint8Array)=>Promise<void>}
 */
function makeShipTelemetryPublisher(client, channel) {
  return async function publishShipTelemetry(packedTelemetry) {
    if (!client || !packedTelemetry) {
      return;
    }
    const message = new deps.LXMessage({
      // Overwritten by RFed's wrapChannelMessage before signing.
      sourceHash: new Uint8Array(DESTINATION_HASH_BYTES),
      destinationHash: new Uint8Array(DESTINATION_HASH_BYTES),
      title: "",
      content: "",
      fields: new Map([[FIELD_TELEMETRY, packedTelemetry]]),
    });
    await client.publish(channel, message);
  };
}

/**
 * Drains the posts the federation node queued for this device (RFed §3.5) —
 * everything published while we were offline or whose live push went
 * unconfirmed. The client decodes each pulled post and dispatches it through
 * `client.onMessage`, exactly like a live link push; the queue only lets go
 * of entries once their page Resource is proven (§3.5), so an interrupted
 * drain simply re-serves them next time.
 *
 * @param {object} client - An `RFedClient` (connected and helloed).
 * @param {string} channel - The channel name to drain.
 * @param {(...args:any[])=>void} [log]
 * @returns {Promise<number>} Posts drained and decoded.
 */
async function drainDeferredMessages(client, channel, log = () => {}) {
  if (!client) return 0;
  try {
    const total = await client.pullAll(channel);
    if (total > 0) {
      log(`Drained ${total} queued post(s) from the RFed node`);
    }
    return total;
  } catch (e) {
    log(`RFed pull failed: ${e.message}`);
    return 0;
  }
}

/** Default link-session maintenance cadence (re-connect + re-hello). */
const DEFAULT_SESSION_INTERVAL_MS = 60 * 1000;

/**
 * Brings up an RFed v3 channel client against a federation node.
 *
 * The v3 client speaks RFed §3 on one link to the node's `rfed.link`
 * destination: it connects (LINKREQUEST + link identify), sends `/hello`,
 * and is then served — live channel pushes arrive on the held link through
 * `client.onMessage`, and anything published while we were offline waits in
 * the node's per-device queue until `pullAll` drains it (§3.5).
 *
 * The session is maintained on a timer: when the link has dropped (or the
 * node identity was not yet known at first connect), the next tick reconnects,
 * re-hellos and re-subscribes. Subscriptions are hello-renewed (§10 — 30 days
 * after the last hello), so an hourly cadence keeps the registration alive
 * indefinitely; queued posts are drained on the pull cadence.
 *
 * @param {object} rns - A Reticulum instance.
 * @param {object} identity - This node's Reticulum identity.
 * @param {{nodeHashHex:string, channel:string, sessionIntervalMs?:number, pullIntervalMs?:number}} options
 *   `nodeHashHex` is the node's `rfed.link` destination hash (the only
 *   destination a v3 federation node announces). `sessionIntervalMs` (default
 *   60s) re-establishes the link session when it has dropped;
 *   `pullIntervalMs` (default 5 min) drains queued posts.
 * @param {(decoded:any)=>void} onMessage - Callback for each decoded post
 *   (live push or pulled from the queue).
 * @param {(...args:any[])=>void} [log]
 * @returns {Promise<{client:object, teardown:()=>void}>}
 */
async function setupRFed(rns, identity, options, onMessage, log) {
  const debug = typeof log === "function" ? log : () => {};
  const nodeHashHex = options && options.nodeHashHex;
  const channel = options && options.channel;
  if (!nodeHashHex || !channel) {
    throw new Error("setupRFed requires nodeHashHex and channel");
  }
  const client = new deps.RFedClient({ identity, rns });
  client.onMessage = onMessage;
  const nodeHash = deps.fromHex(nodeHashHex);

  // One session establishment: connect (or reuse the live link), hello,
  // subscribe. Every step is idempotent, so calling this after a drop or a
  // failed first connect simply finishes the rest. Errors are logged, never
  // thrown — the next tick retries.
  const establish = async () => {
    try {
      if (!client.link) {
        await client.connect(nodeHash);
        debug(`Connected to rfed.link node ${nodeHashHex}`);
      }
      if (!client.helloDone) {
        await client.hello();
        debug(`RFed node ${nodeHashHex} answered the hello`);
      }
      await client.subscribe(channel);
      debug(`Subscribed to rfed channel "${channel}" on node ${nodeHashHex}`);
      return true;
    } catch (e) {
      debug(`rfed session with ${nodeHashHex} not established: ${e.message}`);
      return false;
    }
  };

  await establish();
  const sessionMs =
    options.sessionIntervalMs && options.sessionIntervalMs > 0
      ? options.sessionIntervalMs
      : DEFAULT_SESSION_INTERVAL_MS;
  const sessionTimer = setInterval(() => {
    establish().catch(() => {});
  }, sessionMs);

  // Periodically drain the node's per-device queue (posts published while we
  // were offline or whose live push went unconfirmed). pullAll decodes each
  // post and dispatches it through client.onMessage like a live push.
  const pullMs =
    options.pullIntervalMs && options.pullIntervalMs > 0
      ? options.pullIntervalMs
      : DEFAULT_PULL_INTERVAL_MS;
  const pullTimer = setInterval(() => {
    drainDeferredMessages(client, channel, debug).catch(() => {});
  }, pullMs);

  return {
    client,
    teardown: () => {
      clearInterval(sessionTimer);
      clearInterval(pullTimer);
      Promise.resolve(client.close()).catch(() => {});
    },
  };
}

/**
 * Builds an async `publish(packedSnapshot)` that publishes own telemetry to the
 * channel by ingesting directly into the embedded RFed node (in-process).
 *
 * When the plugin runs its own RFed federation node, the node and its client
 * share one Reticulum instance and identity. A link-based `RFedClient` cannot
 * reach a destination in the same process — a local announce is never
 * ingested (so the node's identity is never recallable) and an outbound
 * packet to a local destination has no path — so the local transmitter feeds
 * the node's ingest directly instead.
 *
 * The snapshot is wrapped with the canonical `wrapChannelMessage` codec
 * (EC-encrypted to the channel identity, RTID-preluded, LXMF-signed) —
 * identical bytes to what a remote `RFedClient.publish` puts on the wire —
 * then stored under the derived content id and fanned out to subscribers
 * (RFed §4.2–§4.3), exactly what `/channel/publish` does after its gates.
 * The embedded node therefore looks and behaves like a regular federation
 * node to everything outside. The local publish skips the stamp and link
 * gates (the operator trusts their own node); remote publishers still must
 * stamp.
 *
 * @param {object} node - An `RFedNode` (the embedded federation node).
 * @param {object} senderIdentity - This node's Reticulum identity (signs + EC).
 * @param {string} channel - The channel name to publish on.
 * @returns {(packedTelemetry:Uint8Array)=>Promise<void>}
 */
function makeEmbeddedShipTelemetryPublisher(node, senderIdentity, channel) {
  return async function publishShipTelemetry(packedTelemetry) {
    if (!node || !packedTelemetry) {
      return;
    }
    const { ItemStore, wrapChannelMessage } = require("@reticulum/rfed");
    const { deriveChannel } = require("@reticulum/rfed");
    const { identity: channelIdentity, channelHash } =
      await deriveChannel(channel);
    const senderLxmDeliveryHash = await deps.deliveryHashFor(senderIdentity);
    const message = new deps.LXMessage({
      // Overwritten by RFed's wrapChannelMessage before signing.
      sourceHash: new Uint8Array(DESTINATION_HASH_BYTES),
      destinationHash: new Uint8Array(DESTINATION_HASH_BYTES),
      title: "",
      content: "",
      fields: new Map([[FIELD_TELEMETRY, packedTelemetry]]),
    });
    const { innerBlob } = await wrapChannelMessage({
      channelIdentity,
      senderIdentity,
      senderLxmDeliveryHash,
      lxmMessage: message,
    });
    // The trusted ingest path of §4.2 without its link/stamp gates: store
    // under the derived content id (dedup), then fan out to subscribers.
    const id = await ItemStore.itemId(channelHash, innerBlob);
    if (node.itemStore.remembers(id)) {
      return;
    }
    const stored = await node.itemStore.put(channelHash, innerBlob, null, 0);
    if (!stored.stored) {
      throw new Error("embedded RFed node refused the publish (storage)");
    }
    await node._fanoutPost(channelHash, innerBlob);
  };
}

/**
 * Wires an in-process RFed client to the embedded federation node so received
 * channel messages reach the telemetry handler without a link.
 *
 * Taps the node's Channel Fanout (§4.3): every post the node ingests —
 * whether published live by a remote boat over the mesh or originated by
 * this node's own transmitter — is decoded with the canonical
 * `unwrapChannelMessage` codec and passed to `onMessage` with the same shape
 * a link-based `RFedClient` produces. Only the configured channel is decoded
 * (posts for other channels are skipped); the node's own published echo is
 * dropped by the existing self-identity guard in
 * {@link handleInboundShipTelemetry} (the next layer up), matching how the
 * remote path handles its own echo.
 *
 * This is the receive-side counterpart to {@link makeEmbeddedShipTelemetryPublisher}
 * and exists because a link-based `RFedClient` cannot reach a destination in
 * the same Reticulum process (see {@link makeEmbeddedShipTelemetryPublisher}'s
 * rationale). The embedded node stays a normal federation node to everything
 * outside: remote boats subscribe, publish and pull over one `rfed.link`
 * session exactly as they would to any rfed node.
 *
 * When `identity` is supplied, the local device is also registered as a
 * channel subscriber directly in the node's `SubscriptionTable` (its Device
 * Address is the `lxmf.delivery` hash of the identity, RFed §1/§3.1).
 * Without registering, the telemetry channel would have zero subscribers, so
 * the node's `rfedSubscriptions` status would read 0 — and the fanout would
 * never queue posts for the local device. Registering directly makes the
 * node both serve *and* subscribe to the channel; the entry is removed on
 * teardown.
 *
 * The local device never holds a link (see above), so `_fanoutPost`'s live
 * push is never attempted for it and the post is deferred into the
 * per-device queue instead. The `_fanoutPost` wrapper below drops that
 * just-enqueued copy right after delivering in-process, so the deferred
 * queue (and its on-disk persistence) stays free of a stale, never-pulled
 * backlog.
 *
 * @param {object} node - An `RFedNode` (the embedded federation node).
 * @param {string} channel - The channel name to decode.
 * @param {(decoded:any)=>void} onMessage - Callback for each decoded message.
 * @param {(...args:any[])=>void} [log]
 * @param {object} [identity] - This node's Reticulum identity. When supplied,
 *   the local device is registered as a channel subscriber so the fanout
 *   queues for it and the subscription count is non-zero.
 * @returns {Promise<{teardown:()=>void}>}
 */
async function setupEmbeddedRFedClient(
  node,
  channel,
  onMessage,
  log,
  identity,
) {
  const debug = typeof log === "function" ? log : () => {};
  if (!node) {
    return { teardown: () => {} };
  }
  const { deriveChannel, deliveryHashFor } = require("@reticulum/rfed");
  const { unwrapChannelMessage } = require("@reticulum/rfed");
  const { identity: channelIdentity, channelHash: expectedChannelHash } =
    await deriveChannel(channel);
  const channelDeliveryHash = await deliveryHashFor(channelIdentity);
  const expectedChannelHex = deps.toHex(expectedChannelHash);

  // Register the local device as a channel subscriber directly in the node's
  // SubscriptionTable (see the rationale above). The Device Address (§1, §3.1)
  // is the lxmf.delivery hash of the identity — not the bare identity hash.
  let deviceAddress = null;
  if (
    identity &&
    node.subscriptions &&
    typeof node.subscriptions.subscribe === "function"
  ) {
    try {
      deviceAddress = await deliveryHashFor(identity);
      node.subscriptions.subscribe(deviceAddress, expectedChannelHash, false);
      debug(`Registered local RFed subscription for channel "${channel}"`);
    } catch (e) {
      debug(`Failed to register local RFed subscription: ${e.message}`);
    }
  }

  const originalFanout = node._fanoutPost.bind(node);
  node._fanoutPost = async (channelHash, post) => {
    await originalFanout(channelHash, post);
    const isOurChannel =
      channelHash &&
      channelHash.length === DESTINATION_HASH_BYTES &&
      deps.toHex(channelHash) === expectedChannelHex;
    // The local subscription makes `originalFanout` defer this post for the
    // local device (it never holds a link, so the live push is skipped). We
    // deliver in-process below instead, so drop the just-enqueued copy to
    // keep the deferred queue (and its on-disk persistence) free of a stale,
    // never-pulled backlog.
    if (isOurChannel && deviceAddress && node.deferred) {
      try {
        node.deferred.dropDevice(deviceAddress);
      } catch {
        /* best effort */
      }
    }
    // Decode and dispatch to the telemetry handler. The node's own echo is
    // dropped downstream by the self-identity guard; a malformed/foreign
    // post is logged and never throws.
    if (!isOurChannel) {
      return;
    }
    try {
      const decoded = await unwrapChannelMessage({
        innerBlob: post,
        channelIdentity,
        channelDeliveryHash,
        rns: node.rns,
      });
      onMessage({
        ...decoded,
        channelHash: new Uint8Array(channelHash),
        channelName: channel,
      });
    } catch (e) {
      debug(`Embedded RFed receive decode error: ${e.message}`);
    }
  };

  return {
    teardown: () => {
      // Remove the own property so the prototype method is used again.
      delete node._fanoutPost;
      // Drop the local subscription we registered so it doesn't linger (e.g.
      // across a reconfigure), inflating the count or queueing posts the
      // client no longer consumes.
      if (deviceAddress && node.subscriptions) {
        try {
          node.subscriptions.unsubscribe(deviceAddress, expectedChannelHash);
        } catch {
          /* best effort */
        }
      }
    },
  };
}

module.exports = {
  deps,
  SCHEMA_VERSION,
  DEFAULT_CHANNEL,
  DEFAULT_PULL_INTERVAL_MS,
  effectiveChannel,
  encodeShipTelemetry,
  decodeShipTelemetry,
  shipTelemetryToValues,
  buildShipTelemetryDelta,
  handleInboundShipTelemetry,
  makeShipTelemetryPublisher,
  makeEmbeddedShipTelemetryPublisher,
  drainDeferredMessages,
  setupRFed,
  setupEmbeddedRFedClient,
};

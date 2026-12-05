/**
 * Reticulum status and statistics reporting to Signal K.
 *
 * Gathers connectivity information from the Reticulum node and formats it
 * for Signal K, similar to how the signalk-meshtastic plugin exposes
 * node information.
 *
 * @file status.js
 */

const { toHex } = require("@reticulum/core");

/**
 * Sanitizes a free-form Reticulum interface name into a stable, path-safe
 * identifier for use as a Signal K path segment.
 *
 * Signal K path segments must not contain whitespace or punctuation, but a
 * Reticulum interface name is free-form text (e.g. "Lille Oe NAS") and so
 * cannot be used verbatim — doing so produces broken paths like
 * `communication.reticulum.interfaces.Lille Oe NAS.bytesReceived`. Any run of
 * characters outside `[a-zA-Z0-9]` (spaces, dots, dashes, slashes, …) collapses
 * to a single underscore, leading/trailing underscores are trimmed, and an
 * empty result falls back to `"interface"` so the segment is never empty.
 *
 * This is an id *derived from the name*, not the name itself: the human-readable
 * `name` is still published verbatim in the `interfaces` array value so
 * dashboards can display it.
 *
 * @param {string} raw
 * @returns {string}
 */
function sanitizePathSegment(raw) {
  const cleaned = String(raw || "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "interface";
}

/**
 * Extracts relevant statistics from a Reticulum interface.
 *
 * @param {object} iface - Reticulum interface instance
 * @returns {{id: string, name: string, type: string, online: boolean, bitrate: number, rxb: number, txb: number}|null}
 */
function getInterfaceStats(iface) {
  if (!iface) {
    return null;
  }
  const name = iface.name || "unknown";
  /** Ingress-control counters (burst latches, held announces, dropped path
   * requests, protocol violations) from `Interface.getStats()`. Present on
   * real interfaces (@reticulum/core 0.7+); absent on ad-hoc test fakes. A
   * blackholed announce path is the field failure behind "the node looks
   * online but nothing is delivered", so these are surfaced as Signal K
   * paths for remote diagnosis. */
  let ingress = null;
  if (typeof iface.getStats === "function") {
    try {
      const stats = iface.getStats();
      if (stats && typeof stats === "object") {
        ingress = {
          announceBurstActive: !!stats.announceBurstActive,
          announceBurstCount: Number(stats.announceBurstCount) || 0,
          heldAnnounces: Number(stats.heldAnnounces) || 0,
          prBurstActive: !!stats.prBurstActive,
          prBurstCount: Number(stats.prBurstCount) || 0,
          prBurstDrops: Number(stats.prBurstDrops) || 0,
          protocolViolations: Number(stats.protocolViolations) || 0,
          packetFilterHits: Number(stats.packetFilterHits) || 0,
        };
      }
    } catch {
      /* best effort */
    }
  }
  return {
    id: sanitizePathSegment(name),
    name,
    type: iface.constructor?.name || "unknown",
    online: !!iface.online,
    bitrate: Number(iface.bitrate) || 0,
    rxb: Number(iface.rxb) || 0,
    txb: Number(iface.txb) || 0,
    ingress,
  };
}

/**
 * Gathers all relevant status information from a Reticulum node.
 *
 * @param {object} rns - The Reticulum node instance
 * @param {object} [_lxmf] - Optional LXMF router instance
 * @param {object} [_nomadnet] - Optional NomadNet site instance
 * @param {object} [_rfed] - Optional RFed client instance
 * @param {object} [_embeddedPropagation] - Optional embedded LXMF propagation node
 * @param {object} [_embeddedRfed] - Optional embedded RFed federation node
 * @param {object} [identity] - Optional Reticulum identity instance
 * @param {string} [displayName] - Optional display name
 * @param {string|null} [clientPropagationNode] - Destination hash of the
 *   configured or auto-discovered *external* LXMF propagation node this
 *   plugin uses as a store-and-forward client (null when none/unknown);
 *   only surfaced when no embedded propagation node is running
 * @returns {Promise<{identityHash: string, displayName: string, interfaces: object[], interfacesFailed: object[], links: number, destinationsKnown: number, stampsGeneration: boolean, stampsDestinationValue: number|null, stampsEnforce: boolean, stampsRequiredValue: number|null, destinationsOwned: number, destinationsStamped: number, interfacesConnected: number, bytesReceived: number, bytesTransmitted: number, resourcesOutgoing: number, resourcesIncoming: number, pendingRequests: number, pendingLinkProofs: number, splitResources: number, failedSplitResources: number, heapUsedBytes: number, lxmfPropagationNode: string|null, rfedNode: string|null, embeddedPropagationRunning: boolean, lxmfPropagationStored: number, embeddedRfedRunning: boolean, rfedPostsStored: number, rfedSubscriptions: number}>}
 */
async function getStatus(
  rns,
  _lxmf,
  _nomadnet,
  _rfed,
  _embeddedPropagation,
  _embeddedRfed,
  identity,
  displayName,
  clientPropagationNode = null,
  failedInterfaces = [],
) {
  const interfaces = [];
  let interfacesConnected = 0;
  let bytesReceived = 0;
  let bytesTransmitted = 0;

  if (rns?.transport?.interfaces) {
    for (const iface of rns.transport.interfaces) {
      const stats = getInterfaceStats(iface);
      if (stats) {
        interfaces.push(stats);
        if (stats.online) {
          interfacesConnected += 1;
        }
        bytesReceived += stats.rxb;
        bytesTransmitted += stats.txb;
      }
    }
  }

  // Ensure each interface has a unique path-safe id so the per-interface
  // Signal K paths never collide when two names sanitize to the same segment
  // (e.g. "Lille Oe" and "Lille.Oe" both → "Lille_Oe"). The first occurrence
  // keeps its base id; later collisions get a `_2`, `_3`, … suffix.
  const usedIds = new Set();
  for (const stats of interfaces) {
    let id = stats.id;
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${id}_${n}`)) n += 1;
      id = `${id}_${n}`;
    }
    usedIds.add(id);
    stats.id = id;
  }

  let links = 0;
  // activeLinks is a Map of established transport connections
  // These are ephemeral and exist only during active exchanges
  if (rns?.transport?.activeLinks) {
    links = rns.transport.activeLinks.size;
  }

  // Memory-pressure observability: per-link registry sizes summed across all
  // active links, plus the process heap size. A resource/transfer leak shows
  // up as these growing while `links` itself stays flat — exactly the
  // signature of the 2026-10-17 lille-oe OOM, where torn-down links were
  // retained by their own resource registries during a sync-failure storm.
  let resourcesOutgoing = 0;
  let resourcesIncoming = 0;
  let pendingRequests = 0;
  let pendingLinkProofs = 0;
  let splitResources = 0;
  let failedSplitResources = 0;
  if (rns?.transport?.activeLinks) {
    for (const link of rns.transport.activeLinks.values()) {
      resourcesOutgoing += link.outgoingResources?.size ?? 0;
      resourcesIncoming += link.incomingResources?.size ?? 0;
      pendingRequests += link.pendingRequests?.size ?? 0;
      pendingLinkProofs += link._pendingLinkProofs?.size ?? 0;
      splitResources += link.splitResources?.size ?? 0;
      failedSplitResources += link.failedSplitResources?.size ?? 0;
    }
  }
  let heapUsedBytes = 0;
  try {
    heapUsedBytes = process.memoryUsage().heapUsed;
  } catch (_e) {
    // Non-Node runtimes without process.memoryUsage: report 0.
  }

  let destinationsKnown = 0;
  // The routing table contains learned destinations from announces
  if (rns?.transport?.routingTable?.routes) {
    destinationsKnown = rns.transport.routingTable.routes.size;
  }

  // RNS 1.6 proof-of-work stamp state. The knobs are process-global
  // TransportCore statics (the plugin owns them per start()), and each of
  // the node's own destinations mines its announce stamp one-shot inside
  // the awaited announce() — `destinationsStamped` lagging
  // `destinationsOwned` after a restart is exactly the "announces still
  // mining" signal (minutes per destination at the 25.0 rollout target on
  // slow hardware; a worker-less fast-stamper fallback freezes the whole
  // event loop per destination instead).
  const stampsGeneration =
    rns?.transport?.constructor?.STAMP_DESTINATIONS === true;
  const stampsDestinationValue =
    rns?.transport?.constructor?.DESTINATION_VALUE ?? null;
  const stampsEnforce = rns?.transport?.constructor?.STAMPS_ENFORCED === true;
  const stampsRequiredValue =
    rns?.transport?.constructor?.DESTINATION_COST ?? null;
  let destinationsOwned = 0;
  let destinationsStamped = 0;
  if (rns?.transport?.localDestinations) {
    for (const dest of rns.transport.localDestinations.values()) {
      destinationsOwned += 1;
      if (dest?._stamp != null) destinationsStamped += 1;
    }
  }

  // Check embedded nodes
  const embeddedPropagationRunning = !!_lxmf?.propagationNode;
  const embeddedRfedRunning = !!_embeddedRfed;

  // Get propagation node stats and destination hash
  let lxmfPropagationStored = 0;
  let propagationNodeHash = null;
  if (embeddedPropagationRunning && _lxmf.propagationDest) {
    lxmfPropagationStored = _lxmf.propagationNode.store.size || 0;
    // Get the propagation node's destination hash from the destination
    try {
      if (_lxmf.propagationDest.destinationHash) {
        propagationNodeHash = toHex(_lxmf.propagationDest.destinationHash);
      }
    } catch (e) {}
  }

  // Get RFed node stats and destination hash
  let rfedPostsStored = 0;
  let rfedSubscriptions = 0;
  let rfedNodeHash = null;
  if (embeddedRfedRunning) {
    rfedPostsStored = _embeddedRfed?.itemStore?.entriesOldestFirst
      ? _embeddedRfed.itemStore.entriesOldestFirst().length || 0
      : 0;
    rfedSubscriptions = _embeddedRfed?.subscriptions?.exportRecords
      ? _embeddedRfed.subscriptions.exportRecords().length || 0
      : 0;
    // The RFed node's destination hash is its `rfed.link` aspect hash (the
    // only destination a v3 node announces and the one remote devices link
    // to), not the LXMF delivery hash of its identity.
    try {
      rfedNodeHash = _embeddedRfed?.nodeHash
        ? toHex(_embeddedRfed.nodeHash)
        : null;
    } catch (e) {
      rfedNodeHash = null;
    }
  }

  return {
    identityHash: identity?.identityHash ? toHex(identity.identityHash) : "",
    displayName: displayName || "",
    interfaces,
    interfacesFailed: failedInterfaces.map((failure) => ({
      type: failure.type ?? "unknown",
      name: (failure.entry && failure.entry.name) || failure.type || "unknown",
      error: failure.error || "unknown error",
    })),
    links,
    destinationsKnown,
    stampsGeneration,
    stampsDestinationValue,
    stampsEnforce,
    stampsRequiredValue,
    destinationsOwned,
    destinationsStamped,
    interfacesConnected,
    bytesReceived,
    bytesTransmitted,
    resourcesOutgoing,
    resourcesIncoming,
    pendingRequests,
    pendingLinkProofs,
    splitResources,
    failedSplitResources,
    heapUsedBytes,
    lxmfPropagationNode: propagationNodeHash ?? clientPropagationNode ?? null,
    rfedNode: rfedNodeHash,
    embeddedPropagationRunning,
    lxmfPropagationStored,
    embeddedRfedRunning,
    rfedPostsStored,
    rfedSubscriptions,
  };
}

/**
 * Formats status information as Signal K values for `vessels.self`.
 *
 * @param {object} rns - The Reticulum node instance
 * @param {object} [lxmf] - Optional LXMF router instance
 * @param {object} [nomadnet] - Optional NomadNet site instance
 * @param {object} [rfed] - Optional RFed client instance
 * @param {object} [embeddedPropagation] - Optional embedded LXMF propagation node
 * @param {object} [embeddedRfed] - Optional embedded RFed federation node
 * @param {object} [identity] - Optional Reticulum identity instance
 * @param {string} [displayName] - Optional display name
 * @param {object} [health] - Plugin health snapshot (event-loop lag, recycles)
 * @param {string|null} [clientPropagationNode] - Destination hash of the
 *   configured or auto-discovered *external* LXMF propagation node in use
 *   (null when none/unknown); surfaced when no embedded node is running
 * @returns {Promise<{path: string, value: any}[]>}
 */
async function formatStatusValues(
  rns,
  lxmf,
  nomadnet,
  rfed,
  embeddedPropagation,
  embeddedRfed,
  identity,
  displayName,
  health,
  clientPropagationNode = null,
  failedInterfaces = [],
) {
  const status = await getStatus(
    rns,
    lxmf,
    nomadnet,
    rfed,
    embeddedPropagation,
    embeddedRfed,
    identity,
    displayName,
    clientPropagationNode,
    failedInterfaces,
  );
  const values = [
    {
      path: "communication.reticulum.identityHash",
      value: status.identityHash,
    },
    {
      path: "communication.reticulum.displayName",
      value: status.displayName,
    },
    {
      path: "communication.reticulum.interfacesConnected",
      value: status.interfacesConnected,
    },
    {
      path: "communication.reticulum.interfacesFailed",
      value: status.interfacesFailed.map((failure) => ({
        type: failure.type,
        name: failure.name,
        error: failure.error,
      })),
    },
    {
      path: "communication.reticulum.links",
      value: status.links,
    },
    {
      path: "communication.reticulum.destinationsKnown",
      value: status.destinationsKnown,
    },
    {
      path: "communication.reticulum.stamps.generation",
      value: status.stampsGeneration,
    },
    {
      path: "communication.reticulum.stamps.destinationValue",
      value: status.stampsDestinationValue,
    },
    {
      path: "communication.reticulum.stamps.enforce",
      value: status.stampsEnforce,
    },
    {
      path: "communication.reticulum.stamps.requiredValue",
      value: status.stampsRequiredValue,
    },
    {
      path: "communication.reticulum.stamps.destinationsOwned",
      value: status.destinationsOwned,
    },
    {
      path: "communication.reticulum.stamps.destinationsStamped",
      value: status.destinationsStamped,
    },
    {
      path: "communication.reticulum.resourcesOutgoing",
      value: status.resourcesOutgoing,
    },
    {
      path: "communication.reticulum.resourcesIncoming",
      value: status.resourcesIncoming,
    },
    {
      path: "communication.reticulum.pendingRequests",
      value: status.pendingRequests,
    },
    {
      path: "communication.reticulum.pendingLinkProofs",
      value: status.pendingLinkProofs,
    },
    {
      path: "communication.reticulum.splitResources",
      value: status.splitResources,
    },
    {
      path: "communication.reticulum.failedSplitResources",
      value: status.failedSplitResources,
    },
    {
      path: "communication.reticulum.heapUsed",
      value: status.heapUsedBytes,
    },

    {
      path: "communication.reticulum.bytesReceived",
      value: status.bytesReceived,
    },
    {
      path: "communication.reticulum.bytesTransmitted",
      value: status.bytesTransmitted,
    },
    {
      path: "communication.reticulum.interfaces",
      value: status.interfaces.map((iface) => ({
        id: iface.id,
        name: iface.name,
        type: iface.type,
        online: iface.online,
        bitrate: iface.bitrate,
        bytesReceived: iface.rxb,
        bytesTransmitted: iface.txb,
        ...(iface.ingress ? { ingressControl: iface.ingress } : {}),
      })),
    },
    {
      path: "communication.reticulum.lxmfPropagationNode",
      value: status.lxmfPropagationNode,
    },
    {
      path: "communication.reticulum.rfedNode",
      value: status.rfedNode,
    },
  ];

  // Add per-interface traffic stats. The path segment is the interface's
  // sanitized id (see sanitizePathSegment) — never the free-form name — so a
  // name with whitespace or special characters (e.g. "Lille Oe NAS") cannot
  // produce an invalid Signal K path.
  for (const iface of status.interfaces) {
    values.push(
      {
        path: `communication.reticulum.interfaces.${iface.id}.bytesReceived`,
        value: iface.rxb,
      },
      {
        path: `communication.reticulum.interfaces.${iface.id}.bytesTransmitted`,
        value: iface.txb,
      },
    );
    // Ingress-control counters, when the interface reports them: an announce
    // burst latch holding mesh announces (or a PR-burst dropping path
    // requests) is exactly the "node looks healthy but nothing is delivered"
    // failure class, so the operator can read the live latch state, held
    // announce backlog and drop counts straight off the Signal K paths.
    if (iface.ingress) {
      values.push(
        {
          path: `communication.reticulum.interfaces.${iface.id}.announceBurstActive`,
          value: iface.ingress.announceBurstActive,
        },
        {
          path: `communication.reticulum.interfaces.${iface.id}.announceBurstCount`,
          value: iface.ingress.announceBurstCount,
        },
        {
          path: `communication.reticulum.interfaces.${iface.id}.heldAnnounces`,
          value: iface.ingress.heldAnnounces,
        },
        {
          path: `communication.reticulum.interfaces.${iface.id}.prBurstActive`,
          value: iface.ingress.prBurstActive,
        },
        {
          path: `communication.reticulum.interfaces.${iface.id}.prBurstDrops`,
          value: iface.ingress.prBurstDrops,
        },
        {
          path: `communication.reticulum.interfaces.${iface.id}.protocolViolations`,
          value: iface.ingress.protocolViolations,
        },
        {
          path: `communication.reticulum.interfaces.${iface.id}.packetFilterHits`,
          value: iface.ingress.packetFilterHits,
        },
      );
    }
  }

  // Host-load health from the recovery layer (event-loop lag, whether any
  // interface's outbound path looks wedged, and how many interfaces have
  // been recycled to recover). Absent on servers/tests that do not wire it.
  if (health && typeof health === "object") {
    values.push(
      {
        path: "communication.reticulum.eventLoopLag",
        value: health.eventLoopLagMs ?? 0,
      },
      {
        path: "communication.reticulum.outboundStalled",
        value: health.outboundStalled === true,
      },
      {
        path: "communication.reticulum.interfaceRecycles",
        value: health.interfaceRecycles ?? 0,
      },
    );
    // Metered-internet traffic throttling (traffic.js). The internet state
    // itself is already published on vessels.self by the signalk-internet
    // plugin — only the throttle's engagement (config + network state) is
    // plugin-internal and published here. Absent until the throttle state is
    // known so a server without the signalk-internet plugin publishes
    // nothing.
    if (typeof health.meteredThrottle === "boolean") {
      values.push({
        path: "communication.reticulum.meteredThrottle",
        value: health.meteredThrottle,
      });
    }
  }

  // Add embedded nodes status
  values.push(
    {
      path: "communication.reticulum.embeddedPropagationRunning",
      value: status.embeddedPropagationRunning,
    },
    {
      path: "communication.reticulum.lxmfPropagationStored",
      value: status.lxmfPropagationStored,
    },
    {
      path: "communication.reticulum.embeddedRfedRunning",
      value: status.embeddedRfedRunning,
    },
    {
      path: "communication.reticulum.rfedPostsStored",
      value: status.rfedPostsStored,
    },
    {
      path: "communication.reticulum.rfedSubscriptions",
      value: status.rfedSubscriptions,
    },
  );

  return values;
}

/**
 * Returns metadata definitions for all Signal K paths published by this module.
 *
 * @returns {{path: string, value: object}[]}
 */
function getStatusMetadata() {
  return [
    {
      path: "communication.reticulum.identityHash",
      value: {
        displayName: "Identity hash",
        description:
          "Unique 32-character hex identifier for this Reticulum node",
      },
    },
    {
      path: "communication.reticulum.displayName",
      value: {
        displayName: "Display name",
        description: "Human-readable name announced by this node",
      },
    },
    {
      path: "communication.reticulum.interfacesConnected",
      value: {
        displayName: "Interfaces connected",
        description: "Number of interfaces currently online",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.interfacesFailed",
      value: {
        displayName: "Interfaces failed",
        description:
          "Interfaces that failed to connect and are being retried in the " +
          "background — inspect `error` for the cause (e.g. a wrong serial " +
          "port)",
      },
    },
    {
      path: "communication.reticulum.links",
      value: {
        displayName: "Active links",
        description:
          "Number of active transport connections (ephemeral, non-zero only during active exchanges)",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.destinationsKnown",
      value: {
        displayName: "Destinations known",
        description:
          "Number of remote destinations in the routing table (peers reachable via announces)",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.stamps.generation",
      value: {
        displayName: "RNS 1.6 stamp emission",
        description:
          "Whether this node carries RNS 1.6 proof-of-work stamps on its announces, path requests and link requests (the stamps.generation config switch)",
      },
    },
    {
      path: "communication.reticulum.stamps.destinationValue",
      value: {
        displayName: "Announce stamp target value",
        description:
          "Proof-of-work target the node mines its announce stamps against (fractional 8.8 fixed-point cost; the RNS 1.6.1 rollout default is 25.0). Mining takes seconds per destination on fast hardware, minutes on slow ones",
      },
    },
    {
      path: "communication.reticulum.stamps.enforce",
      value: {
        displayName: "Enforce stamps on received traffic",
        description:
          "Whether announces and path requests without a sufficient stamp are rejected, and link requests below the destination's advertised cost are refused. Off during the RNS rollout: enforcement rejects every pre-1.6 peer outright",
      },
    },
    {
      path: "communication.reticulum.stamps.requiredValue",
      value: {
        displayName: "Required announce stamp value",
        description:
          "Minimum announce stamp value accepted when enforcement is on. Link requests are checked against each destination's advertised cost, path requests against the reference's 15.8 PR cost",
      },
    },
    {
      path: "communication.reticulum.stamps.destinationsOwned",
      value: {
        displayName: "Own destinations",
        description:
          "Number of this node's own registered destinations that carries an announce",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.stamps.destinationsStamped",
      value: {
        displayName: "Destinations with a mined stamp",
        description:
          "Own destinations holding their one-shot announce proof-of-work stamp. Lagging destinationsOwned right after a restart means announces are still queuing on mining; stuck at zero with stamp emission on means announce stamp mining never completes (check for a wedged stamper worker falling back to synchronous mining)",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.resourcesOutgoing",
      value: {
        displayName: "Outgoing resource transfers",
        description:
          "In-flight outgoing Resource transfers registered across active links. Growth while `links` stays flat indicates a transfer leak",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.resourcesIncoming",
      value: {
        displayName: "Incoming resource transfers",
        description:
          "In-flight incoming Resource transfers registered across active links. Growth while `links` stays flat indicates a stalled transfer leak",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.pendingRequests",
      value: {
        displayName: "Pending REQUESTs",
        description:
          "REQUEST/RESPONSE round-trips awaiting their responses across active links",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.pendingLinkProofs",
      value: {
        displayName: "Pending link proofs",
        description:
          "Sent CTX_NONE link DATA packets awaiting their PROOF across active links",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.splitResources",
      value: {
        displayName: "Split resources in progress",
        description:
          "Multi-segment Resource transfers being assembled, keyed by first segment hash",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.failedSplitResources",
      value: {
        displayName: "Failed split resources",
        description:
          "Transfer hashes rejected after a failed split transfer; grows monotonically per failed multi-segment transfer",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.heapUsed",
      value: {
        displayName: "Node heap used",
        description:
          "V8 heap in use by the host process — the direct signal for memory exhaustion",
        units: "bytes",
      },
    },

    {
      path: "communication.reticulum.interfaces",
      value: {
        displayName: "Interfaces",
        description:
          "List of all Reticulum interfaces and their status. Each entry " +
          "carries a path-safe id (used as the per-interface path segment), " +
          "the human-readable name, type, online flag, bitrate and " +
          "bytesReceived/bytesTransmitted traffic counters.",
        type: "array",
      },
    },
    {
      path: "communication.reticulum.bytesReceived",
      value: {
        displayName: "Bytes received",
        description: "Total bytes received across all interfaces",
        units: "bytes",
      },
    },
    {
      path: "communication.reticulum.bytesTransmitted",
      value: {
        displayName: "Bytes transmitted",
        description: "Total bytes transmitted across all interfaces",
        units: "bytes",
      },
    },
    {
      path: "communication.reticulum.lxmfPropagationNode",
      value: {
        displayName: "LXMF propagation node",
        description:
          "The 32-character destination hash of the LXMF propagation node in use: the plugin's own embedded node when one is running, otherwise the configured or auto-discovered external node used for store-and-forward. Null when no propagation node is in use.",
        type: "string",
        pattern: "^[0-9a-f]{32}$",
      },
    },
    {
      path: "communication.reticulum.rfedNode",
      value: {
        displayName: "RFed federation node",
        description:
          "If running an embedded RFed federation node, the 32-character destination hash of the node. Otherwise null when not running an embedded RFed.",
        type: "string",
        pattern: "^[0-9a-f]{32}$",
      },
    },
    {
      path: "communication.reticulum.embeddedPropagationRunning",
      value: {
        displayName: "Embedded LXMF propagation node",
        description:
          "Whether the plugin is running an embedded LXMF propagation node",
        type: "boolean",
      },
    },
    {
      path: "communication.reticulum.lxmfPropagationStored",
      value: {
        displayName: "LXMF propagation stored messages",
        description:
          "Number of messages stored in the embedded LXMF propagation node",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.embeddedRfedRunning",
      value: {
        displayName: "Embedded RFed federation node",
        description:
          "Whether the plugin is running an embedded RFed federation node",
        type: "boolean",
      },
    },
    {
      path: "communication.reticulum.rfedPostsStored",
      value: {
        displayName: "RFed stored posts",
        description:
          "Number of channel posts stored in the embedded RFed federation node",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.rfedSubscriptions",
      value: {
        displayName: "RFed channel subscriptions",
        description:
          "Number of channel subscriptions in the embedded RFed federation node",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.eventLoopLag",
      value: {
        displayName: "Event loop lag",
        description:
          "Latest Signal K server event-loop lag sample (timer drift), ms — " +
          "large values mean the host/process is overloaded, which can stall " +
          "the plugin's outbound traffic",
        units: "ms",
      },
    },
    {
      path: "communication.reticulum.outboundStalled",
      value: {
        displayName: "Outbound traffic stalled",
        description:
          "True when a connected interface has stopped transmitting while " +
          "online and recovery is under way",
      },
    },
    {
      path: "communication.reticulum.interfaceRecycles",
      value: {
        displayName: "Interface recycles",
        description:
          "Interfaces rebuilt this run to recover a wedged transmit path " +
          "(the in-process equivalent of a server restart)",
        units: "count",
      },
    },
    {
      path: "communication.reticulum.meteredThrottle",
      value: {
        displayName: "Metered traffic throttle",
        description:
          "Whether 3rd-party mesh traffic is currently throttled because " +
          "the internet connection is metered (network.internet.state; see " +
          "that path for the state itself; only with the throttle setting " +
          "enabled)",
      },
    },
  ];
}

module.exports = {
  sanitizePathSegment,
  getInterfaceStats,
  getStatus,
  formatStatusValues,
  getStatusMetadata,
};

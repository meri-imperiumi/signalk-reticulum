/**
 * Embedded LXMF propagation node and RFed federation node support.
 *
 * When enabled, the plugin runs an LXMF propagation node and/or an RFed
 * federation node directly inside the plugin process, sharing the Reticulum
 * instance and identity with the rest of the plugin. This provides
 * store-and-forward messaging and channel telemetry services to the mesh
 * without requiring external nodes.
 *
 * The nodes use the same disk-persisted stores as the standalone
 * @reticulum/node CLI tools, so state survives restarts.
 *
 * @file embedded-nodes.js
 */

const RNS = require("@reticulum/core");
const { RFedNode } = require("@reticulum/rfed");
const { makeThrottledIngestFilter } = require("./traffic");

// Storage utilities from @reticulum/node, exported top-level since 0.8
const { loadLXMFStore, saveLXMFStore, loadRFedStores, saveRFedStores } =
  require("@reticulum/node");

/** Default maintenance interval (seconds) - same as rfed CLI */
const MAINTENANCE_INTERVAL_DEFAULT = 3600;

/** Injected dependencies; tests swap these for fakes. */
const deps = {
  RFedNode,
  loadLXMFStore,
  saveLXMFStore,
  loadRFedStores,
  saveRFedStores,
};

/**
 * Sets up an embedded LXMF propagation node on the given LXMF router.
 *
 * The propagation node is configured with:
 * - A disk-persisted message store (if storage is available), capped at 500 MB
 *   by default (matching the Python lxmd reference's default messagestore)
 * - Configurable stamp cost (default 16)
 * - Autopeering disabled by default (can be enabled in config)
 * - Static propagation peers (optional)
 *
 * @param {object} options
 * @param {object} options.lxmf - The LXMRouter instance
 * @param {object} options.identity - The Reticulum identity
 * @param {object} options.config - Plugin configuration
 * @param {string|null} options.dataDir - Plugin data directory (for storage)
 * @param {number} [options.announceIntervalMs] - When positive, re-announce
 *   the `lxmf.propagation` destination at this cadence so cached mesh paths
 *   stay fresh (PROTOCOL-SPEC.md §7.5 / §9.7); 0/absent keeps the single
 *   announce done at start.
 * @param {object} [options.traffic] - Metered-internet traffic policy (see
 *   `traffic.js`). When `throttleThirdParty` is set, the node installs the
 *   `ingestFilter` gate from the start: mirrored 3rd-party traffic (offer-
 *   born peer-sync copies not addressed to the boat or its crew nodes) is
 *   dropped — the metered throttle is applied from the very start when the
 *   plugin boots on an already-metered connection.
 * @param {(...args:any[])=>void} options.log - Logger function
 * @returns {Promise<{node: object|null, teardown: ()=>void}>}
 */
async function setupEmbeddedPropagationNode({
  lxmf,
  config,
  dataDir,
  announceIntervalMs,
  traffic,
  log = () => {},
}) {
  const propConfig = config?.embedded_nodes?.propagation || {};
  const enabled = propConfig.enabled !== false; // Default to true

  if (!enabled) {
    log("Embedded LXMF propagation node disabled in config");
    return { node: null, teardown: () => {} };
  }

  if (!lxmf) {
    log("LXMF router not available; cannot start propagation node");
    return { node: null, teardown: () => {} };
  }

  const stampCost = Number(propConfig.stamp_cost) || 16;
  const peeringCost = Number(propConfig.peering_cost) || 18;
  const autopeer = !!propConfig.autopeer;
  const autopeerMaxCost = Number(propConfig.autopeer_max_cost) || 18;
  // 500 MB matches the Python lxmd reference's default messagestore limit.
  // The cap matters because a propagation node only purges its own copy of a
  // message when the recipient acks from *it* — deliveries made via a peered
  // node (e.g. an internet lxmd) never inform this node, so without a cap the
  // store grows forever with copies this node will never serve again.
  const storageLimitMb = Number(propConfig.storage_limit_mb) || 500;
  const messageTtlDays = Number(propConfig.message_ttl_days) || null;

  const storageLimitBytes = storageLimitMb * 1000 * 1000;
  const messageTtlSecs = messageTtlDays ? messageTtlDays * 24 * 3600 : null;

  let store;
  if (dataDir) {
    try {
      const propDataDir = `${dataDir}/propagation`;
      store = await deps.loadLXMFStore(propDataDir, {
        storageLimitBytes,
        messageTtlSecs,
      });
      log(
        `Loaded LXMF propagation store from ${propDataDir}: ${store.size} message(s)`,
      );
    } catch (e) {
      log(`Failed to load LXMF propagation store: ${e.message}`);
      store = null;
    }
  }

  try {
    // Metered-internet throttle (traffic.js): when the connection is metered
    // and throttling is enabled, mirrored 3rd-party traffic is dropped from
    // the start — only blobs addressed to known-boat lxmf.delivery
    // destinations are stored. The hook is read dynamically per request, so
    // a later boundary flip can also swap it in place without restarting
    // the node.
    const throttled = !!(traffic && traffic.throttleThirdParty);
    const propagationNode = await lxmf.enablePropagation({
      stampCost,
      name: propConfig.name || config?.messaging?.display_name || undefined,
      peeringCost,
      storageLimitBytes,
      messageTtlSecs,
      store,
      ...(throttled
        ? {
            ingestFilter: makeThrottledIngestFilter(traffic.knownHashes || []),
          }
        : {}),
    });

    if (autopeer) {
      lxmf.enableAutopeer(autopeerMaxCost);
    }

    // Set up static peering relationships with configured peers
    const staticPeers = Array.isArray(propConfig.peers)
      ? propConfig.peers.filter((p) => typeof p === "string" && p.length === 32)
      : [];
    for (const peerHex of staticPeers) {
      try {
        const peerHash = RNS.fromHex(peerHex);
        // Request path to the peer so we can establish links for sync
        lxmf.rns.transport
          .requestPath(peerHash)
          .catch((e) =>
            log(`Path request for ${peerHex} failed: ${e.message}`),
          );
        lxmf.peer(peerHash, {
          stampCost: 0,
          stampCostFlexibility: 0,
          peeringCost: peeringCost,
          perTransferLimitKb: 256,
          perSyncLimitKb: 10240,
        });
        log(`LXMF propagation peered with static node ${peerHex}`);
      } catch (e) {
        log(`Failed to peer with static LXMF node ${peerHex}: ${e.message}`);
      }
    }

    await lxmf.announcePropagationNode();
    log(
      `Embedded LXMF propagation node started (stamp cost ${stampCost}, ` +
        `peering cost ${peeringCost}${autopeer ? `, autopeer max cost ${autopeerMaxCost}` : ""})` +
        (throttled
          ? `; metered throttle active: mirroring only ${
              (traffic.knownHashes || []).length
            } known-boat destinations`
          : ""),
    );

    // Periodically re-announce the lxmf.propagation destination so cached
    // mesh paths to it stay fresh (PROTOCOL-SPEC.md §7.5 / §9.7) — without
    // this a transit relay evicts the path within minutes and remote boats
    // can no longer sync from / submit to the node. 0/absent keeps the single
    // announce done above.
    let announceTimer = null;
    if (announceIntervalMs && announceIntervalMs > 0) {
      announceTimer = setInterval(() => {
        Promise.resolve(lxmf.announcePropagationNode()).catch((e) =>
          log(`LXMF propagation re-announce failed: ${e.message}`),
        );
      }, announceIntervalMs);
    }

    // Set up periodic sync with propagation peers (static + autopeered)
    let syncTimer = null;
    let initialSyncTimer = null;
    if (lxmf.syncPeers) {
      const syncOnce = async () => {
        try {
          await lxmf.syncPeers();
          log("LXMF propagation peer sync completed");
        } catch (e) {
          log(`LXMF propagation peer sync failed: ${e.message}`);
        }
      };
      // Initial sync after 5 seconds
      initialSyncTimer = setTimeout(syncOnce, 5000);
      // Periodic sync every 5 minutes
      const intervalMs = 5 * 60 * 1000;
      syncTimer = setInterval(syncOnce, intervalMs);
      log(
        `LXMF propagation sync timer started (static: ${staticPeers.length}, ` +
          `autopeer: ${autopeer ? "enabled" : "disabled"})`,
      );
    }

    // Periodic maintenance: prune old messages and persist store
    let maintenanceTimer = null;
    const maintenanceIntervalMs = 60 * 60 * 1000; // 1 hour default
    if (dataDir) {
      const runMaintenance = async () => {
        try {
          const { aged } = propagationNode.tickMaintenance();
          if (aged > 0) {
            log(`LXMF propagation maintenance: pruned ${aged} aged message(s)`);
          }
          const propDataDir = `${dataDir}/propagation`;
          await deps.saveLXMFStore(propDataDir, propagationNode.store);
        } catch (e) {
          log(`LXMF propagation maintenance failed: ${e.message}`);
        }
      };
      maintenanceTimer = setInterval(runMaintenance, maintenanceIntervalMs);
    }

    const teardown = () => {
      if (initialSyncTimer) clearTimeout(initialSyncTimer);
      if (syncTimer) clearInterval(syncTimer);
      if (maintenanceTimer) clearInterval(maintenanceTimer);
      if (announceTimer) clearInterval(announceTimer);
      // Final persist on shutdown
      if (dataDir && propagationNode?.store) {
        Promise.resolve()
          .then(async () => {
            try {
              const propDataDir = `${dataDir}/propagation`;
              await deps.saveLXMFStore(propDataDir, propagationNode.store);
              log("LXMF propagation store persisted on shutdown");
            } catch (e) {
              log(`LXMF propagation final persist failed: ${e.message}`);
            }
          })
          .catch(() => {});
      }
    };

    return { node: propagationNode, teardown };
  } catch (e) {
    log(`Failed to start embedded LXMF propagation node: ${e.message}`);
    return { node: null, teardown: () => {} };
  }
}

/**
 * Sets up an embedded RFed federation node.
 *
 * The RFed v3 node is configured with:
 * - Disk-persisted stores (item store, subscriptions, deferred queue)
 * - Configurable stamp cost and stamp flexibility (default 16/3)
 * - Periodic maintenance (RFed §10 expiry) and persistence
 *
 * @param {object} options
 * @param {object} options.rns - The Reticulum instance
 * @param {object} options.identity - The Reticulum identity
 * @param {object} options.config - Plugin configuration
 * @param {string|null} options.dataDir - Plugin data directory (for storage)
 * @param {number} [options.announceIntervalMs] - When positive, re-announce
 *   the `rfed.link` destination at this cadence so cached mesh paths stay
 *   fresh (PROTOCOL-SPEC.md §7.5 / §9.7); 0/absent keeps the announce done at
 *   start plus the node's own 6-hour re-announce timer.
 * @param {object} [options.traffic] - Metered-internet traffic policy (see
 *   `traffic.js`). The current `@reticulum/rfed` release has no per-identity
 *   publish/subscribe gate (the §4.2 stamp gate bounds publish abuse but
 *   cannot tell boat traffic from 3rd-party traffic), so the policy is only
 *   logged here; a future reticulum-js release's metered levers plug into
 *   this option.
 * @param {(...args:any[])=>void} options.log - Logger function
 * @returns {Promise<{node: object|null, teardown: ()=>void}>}
 */
async function setupEmbeddedRFedNode({
  rns,
  identity,
  config,
  dataDir,
  announceIntervalMs,
  traffic,
  log = () => {},
}) {
  const rfedConfig = config?.embedded_nodes?.rfed || {};
  const enabled = rfedConfig.enabled !== false; // Default to true

  if (!enabled) {
    log("Embedded RFed federation node disabled in config");
    return { node: null, teardown: () => {} };
  }

  const stampCost = Number(rfedConfig.stamp_cost) || 16;
  const stampFlex = Number(rfedConfig.stamp_flexibility) || 3;
  const maintenanceInterval =
    Number(rfedConfig.maintenance_interval_seconds) ||
    MAINTENANCE_INTERVAL_DEFAULT;
  // 500 MB default: the ItemStore's built-in fallback is the 2 GiB rfed spec
  // default, which is more federation history than a boat node needs. The cap
  // is essential here for the same reason as on the LXMF store: posts fetched
  // by subscribers via a peered node never purge this node's own copy, so
  // without a cap the store grows forever. (Historical note: this value must
  // never be `null` — the store substitutes its default only for `undefined`,
  // and a `null` cap was read as 0 bytes, evicting every post on each ingest.)
  const storageLimitMb = Number(rfedConfig.storage_limit_mb) || 500;

  const storageLimitBytes = storageLimitMb * 1000 * 1000;

  let stores;
  if (dataDir) {
    try {
      const rfedDataDir = `${dataDir}/rfed`;
      stores = await deps.loadRFedStores(rfedDataDir, {
        storageLimitBytes,
      });
      log(
        `Loaded RFed stores from ${rfedDataDir}: ` +
          `${stores.itemStore.entriesOldestFirst().length} stored post(s), ` +
          `${stores.subscriptions.exportRecords().length} subscription(s), ` +
          `${stores.deferred.exportRecords().length} queued post(s).`,
      );
    } catch (e) {
      log(`Failed to load RFed stores: ${e.message}`);
      stores = null;
    }
  }

  if (!stores) {
    // Create empty stores if no data directory
    const { ItemStore, SubscriptionTable, DeferredQueue } =
      require("@reticulum/rfed");
    stores = {
      itemStore: new ItemStore({ storageLimitBytes }),
      subscriptions: new SubscriptionTable(),
      deferred: new DeferredQueue(),
    };
  }

  try {
    const node = new deps.RFedNode({
      identity,
      rns,
      stores,
      config: {
        name: rfedConfig.name || "rfed",
        stampCost,
        stampFlexibility: stampFlex,
        storageLimitBytes,
      },
    });

    await node.start();
    // Metered-internet throttle (traffic.js): the current @reticulum/rfed has
    // no per-identity publish/subscribe gate (the stamp/admission gates bound
    // transfer abuse but cannot tell boat traffic from 3rd-party traffic), so
    // the policy is only surfaced here — a future reticulum-js release's
    // metered levers plug into this option (and into applyMeteredPolicy's
    // flip handler).
    const throttled = !!(traffic && traffic.throttleThirdParty);
    log(
      `Embedded RFed federation node started ` +
        `(stamp cost ${stampCost}, flex ${stampFlex})` +
        (throttled
          ? "; metered throttle requested but no RFed per-identity lever " +
            "is available in the current @reticulum/rfed"
          : ""),
    );

    // Periodically re-announce the node's `rfed.link` destination so cached
    // mesh paths to it stay fresh (PROTOCOL-SPEC.md §7.5 / §9.7) — without
    // this a transit relay evicts the path within minutes and remote boats
    // can no longer reach the link session. 0/absent keeps the announce
    // `node.start()` did plus the node's own 6-hour re-announce timer.
    let announceTimer = null;
    if (announceIntervalMs && announceIntervalMs > 0) {
      announceTimer = setInterval(() => {
        Promise.resolve(node.announce()).catch((e) =>
          log(`RFed re-announce failed: ${e.message}`),
        );
      }, announceIntervalMs);
    }

    // Set up periodic maintenance and persistence. tickMaintenance applies
    // the RFed §10 expiry (30-day hello-renewed subscriptions, 7-day queue
    // entries, 30-day stored posts, 180-day id memory); the plugin owns the
    // cadence and the persistence timing.
    const maintenanceTimer = setInterval(async () => {
      try {
        const { subscriptionsExpired, deferredExpired, itemsExpired } =
          node.tickMaintenance();
        if (dataDir) {
          const rfedDataDir = `${dataDir}/rfed`;
          await deps.saveRFedStores(rfedDataDir, {
            itemStore: node.itemStore,
            subscriptions: node.subscriptions,
            deferred: node.deferred,
          });
        }
        if (subscriptionsExpired || deferredExpired || itemsExpired) {
          log(
            `RFed maintenance: expired ${subscriptionsExpired} subscription(s), ` +
              `${deferredExpired} queued post(s), ${itemsExpired} stored post(s); persisted.`,
          );
        }
      } catch (e) {
        log(`RFed maintenance/persist failed: ${e.message}`);
      }
    }, maintenanceInterval * 1000);

    const teardown = () => {
      clearInterval(maintenanceTimer);
      if (announceTimer) clearInterval(announceTimer);
      if (node && typeof node.stop === "function") {
        node.stop();
      }
      // Final persist on shutdown
      if (dataDir) {
        Promise.resolve()
          .then(async () => {
            try {
              const rfedDataDir = `${dataDir}/rfed`;
              await deps.saveRFedStores(rfedDataDir, {
                itemStore: node.itemStore,
                subscriptions: node.subscriptions,
                deferred: node.deferred,
              });
              log("RFed stores persisted on shutdown");
            } catch (e) {
              log(`RFed final persist failed: ${e.message}`);
            }
          })
          .catch(() => {});
      }
    };

    return { node, teardown };
  } catch (e) {
    log(`Failed to start embedded RFed federation node: ${e.message}`);
    return { node: null, teardown: () => {} };
  }
}

module.exports = {
  deps,
  setupEmbeddedPropagationNode,
  setupEmbeddedRFedNode,
};

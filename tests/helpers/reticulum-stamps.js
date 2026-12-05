/**
 * Turns off RNS 1.6 proof-of-work stamp emission *and* enforcement for this
 * test process.
 *
 * `@reticulum` 0.10.x flipped the stamp emission knobs on by default (RNS
 * 1.6.1 parity, matching upstream's "Enabled stamp generation"). Announce
 * stamps mine inside the awaited `announce()` at `DESTINATION_VALUE` 25.0 —
 * since 0.10.1 the fast node:crypto stamper mines them in its worker thread,
 * but the call still awaits ~20-80 s of wall time per destination (and the
 * WebCrypto default engine blocks far longer) — so any suite that announces
 * real identities stalls. Tests only need the pre-1.6 wire shape.
 *
 * `@reticulum` 0.11.0 additionally flipped the enforcement knobs on by
 * default (RNS 1.6.2 parity): `STAMPS_ENFORCED`/`LR_STAMPS_ENFORCED` drop
 * unstamped announces, path requests and link requests outright, and
 * `ALWAYS_STAMP_LINK_REQUESTS` stamps every link request even to a
 * destination that announced no cost (~hundreds of ms of inline mining per
 * link). Tests with stamp emission off would then blackhole every announce —
 * so the enforcement knobs are pinned off here too, and the always-stamp
 * knob with them.
 *
 * Suites that exercise stamps explicitly opt back in: `tests/plugin.test.js`
 * sets the knobs per case (the plugin owns the switch on every start), and
 * `tests/python-interop.test.js` opts back in (with a reduced announce
 * mining target) to exercise the stamped wire path against the real Python
 * reference. Require and call this before any transport is constructed.
 */

const { TransportCore } = require("@reticulum/core/src/transport/transport.js");

function disableReticulumStamps() {
  TransportCore.STAMP_DESTINATIONS = false;
  TransportCore.STAMP_PATH_REQUESTS = false;
  TransportCore.STAMP_LINK_REQUESTS = false;
  TransportCore.STAMPS_ENFORCED = false;
  TransportCore.LR_STAMPS_ENFORCED = false;
  TransportCore.ALWAYS_STAMP_LINK_REQUESTS = false;
}

module.exports = { disableReticulumStamps, TransportCore };

// The panel and the settings page refuse to go on with a daemon that speaks
// another version: see `protocol-mismatch-panel.test.tsx`.

import { expect, it } from "vitest";

import { PROTOCOL_VERSION } from "../utils/daemon/frames";
import { protocolProblem } from "../utils/daemon/protocol";

it("says which side is behind", () => {
  expect(protocolProblem({ protocol_version: PROTOCOL_VERSION })).toBeNull();
  expect(protocolProblem({ protocol_version: PROTOCOL_VERSION - 1 })).toMatch(/Update the daemon/);
  expect(protocolProblem({})).toMatch(/Update the daemon/);
  expect(protocolProblem({ protocol_version: PROTOCOL_VERSION + 1 })).toMatch(/Update the extension/);
});

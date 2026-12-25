import { SHARE_LINK_APP_URL } from "@t3tools/shared/connectAuth";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHostedChannelSelectionUrl,
  configuredHostedAppUrl,
  hasHostedPairingRequest,
  isHostedStaticApp,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });

  it("keeps pairing on the hosted app while copied links open a server's own app", () => {
    expect(isHostedStaticApp(new URL(SHARE_LINK_APP_URL))).toBe(false);
    expect(configuredHostedAppUrl()).toBe("https://app.t3.codes");
    expect(new URL(buildHostedChannelSelectionUrl({ channel: "nightly" })).origin).toBe(
      "https://app.t3.codes",
    );
  });
});

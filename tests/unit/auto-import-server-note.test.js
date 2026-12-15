import { describe, it, expect, vi } from "vitest";

const local = vi.hoisted(() => ({ value: true }));
vi.mock("@/dashboardGuard", () => ({ isDirectLoopbackPeer: () => local.value }));

const { noteServerSideSearch } = await import("../../src/lib/oauth/utils/autoImportLocation.js");

const reply = (body, status = 200) => async () => Response.json(body, { status });

describe("auto-import server-side search note", () => {
  it("flags a failed lookup requested from another computer", async () => {
    local.value = false;
    const res = await noteServerSideSearch(reply({ found: false, error: "not found" }))(new Request("http://x/"));
    expect(await res.json()).toEqual({ found: false, error: "not found", searchedOnServer: true });
  });

  it("keeps the status of a failed lookup", async () => {
    local.value = false;
    const res = await noteServerSideSearch(reply({ found: false, error: "boom" }, 500))(new Request("http://x/"));
    expect(res.status).toBe(500);
  });

  it("leaves local and successful lookups untouched", async () => {
    local.value = true;
    expect(await (await noteServerSideSearch(reply({ found: false }))(new Request("http://x/"))).json()).toEqual({ found: false });
    local.value = false;
    expect(await (await noteServerSideSearch(reply({ found: true, accessToken: "t" }))(new Request("http://x/"))).json())
      .toEqual({ found: true, accessToken: "t" });
  });
});

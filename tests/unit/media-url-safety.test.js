import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { urlToBase64 } from "open-sse/handlers/imageProviders/_base.js";
import cloudflare from "open-sse/handlers/imageProviders/cloudflareAi.js";
import { BLOCKED_HOSTS, MAX_IMAGE_BYTES } from "open-sse/config/mediaConfig.js";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns", () => ({ default: { promises: { lookup } } }));

const image = "https://cdn.example.test/image";
const redirected = "https://other.example.test/image";
// Use the guard's existing synthetic loopback and link-local fixtures.
const [, loopback, , , linkLocal] = BLOCKED_HOSTS;
const answers = (address) => [{ address, family: 4 }];
const publicAnswers = answers([203, 0, 113, 2].join("."));
const fetchMock = vi.fn();
beforeEach(() => {
  lookup.mockReset().mockResolvedValue(publicAnswers);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

it.each([loopback, linkLocal])("does not fetch images whose DNS answer is blocked", async (address) => {
  lookup.mockResolvedValue(answers(address));
  await expect(urlToBase64(image)).rejects.toMatchObject({ status: 400, requestScoped: true });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("rechecks DNS at redirects and never sends credentials", async () => {
  lookup.mockResolvedValueOnce(publicAnswers).mockResolvedValueOnce(answers(linkLocal));
  fetchMock.mockResolvedValueOnce(Response.redirect(redirected));
  await expect(urlToBase64(image)).rejects.toThrow("internal host");
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(image, expect.objectContaining({
    credentials: "omit", redirect: "manual", headers: { Accept: "image/*" },
    signal: expect.any(AbortSignal), dispatcher: expect.anything(),
  }));
});

it("leaves inline data off the network and rejects a non-HTTP redirect", async () => {
  expect(await urlToBase64("data:image/png;base64,YQ==")).toBe("YQ==");
  expect(fetchMock).not.toHaveBeenCalled();
  fetchMock.mockResolvedValueOnce(Response.redirect("ftp://cdn.example.test/image"));
  await expect(urlToBase64(image)).rejects.toThrow("expected an HTTP(S) URL");
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("cancels an image download that exceeds its byte cap without a content length", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  const cancel = vi.fn();
  fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ pull: (c) => c.enqueue(chunk), cancel })));
  await expect(urlToBase64(image)).rejects.toMatchObject({ status: 413, requestScoped: true });
  expect(cancel).toHaveBeenCalledOnce();
});

it("refuses oversized Cloudflare input before expanding base64 into number arrays", async () => {
  const encoded = "AAAA".repeat(Math.ceil((MAX_IMAGE_BYTES + 1) / 3));
  await expect(cloudflare.buildBody("fixture", { prompt: "describe", image: encoded }))
    .rejects.toMatchObject({ status: 413, requestScoped: true });
});

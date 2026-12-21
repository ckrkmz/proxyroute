import { describe, expect, it } from "vitest";
import { integer, optionalIntegerQuery, readJsonObject, validateObject } from "@/lib/http/requestValidation.js";

function jsonRequest(body, headers = { "Content-Type": "application/json" }) {
  return new Request("http://localhost/api/settings/example", {
    method: "POST", body, headers, duplex: "half",
  });
}

describe("management request validation", () => {
  it.each(["", "null", "[]", "42", "true", '"text"', '{"password":'])("rejects invalid JSON objects: %s", async raw => {
    await expect(readJsonObject(jsonRequest(raw))).rejects.toMatchObject({ status: 400, message: "Invalid JSON object" });
  });

  it("checks the media type by default and uses byte counts rather than JavaScript string lengths", async () => {
    const body = '{"x":"😀"}';
    const bytes = new TextEncoder().encode(body).byteLength;
    const headers = { "Content-Type": "Application/JSON; charset=utf-8" };
    await expect(readJsonObject(jsonRequest(body, headers), { maxBytes: bytes })).resolves.toEqual({ x: "😀" });
    await expect(readJsonObject(jsonRequest(body, headers), { maxBytes: bytes - 1 })).rejects.toMatchObject({ status: 413 });
    await expect(readJsonObject(jsonRequest(body, {}))).rejects.toMatchObject({ status: 415 });
    await expect(readJsonObject(jsonRequest(body, {}), { requireJson: false })).resolves.toEqual({ x: "😀" });
  });

  it("does not trust a small content length and cancels the stream when it exceeds the limit", async () => {
    let canceled = false;
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(8)); },
      cancel() { canceled = true; },
    });
    await expect(readJsonObject(jsonRequest(body, {
      "Content-Type": "application/json", "Content-Length": "4",
    }), { maxBytes: 12 })).rejects.toMatchObject({ status: 413 });
    expect(canceled).toBe(true);
  });

  it("rejects invalid UTF-8 without exposing decoder details", async () => {
    const broken = Uint8Array.of(123, 34, 120, 34, 58, 34, 192, 34, 125);
    await expect(readJsonObject(jsonRequest(broken))).rejects.toMatchObject({ status: 400, message: "Invalid JSON object" });
  });

  it("does not coerce field values and projects only declared fields", () => {
    const fields = { id: integer(1) };
    expect(validateObject(JSON.parse('{"id":2,"__proto__":{"admin":true},"role":"admin"}'), fields)).toEqual({ id: 2 });
    expect(() => validateObject({ id: "2" }, fields)).toThrow("Invalid request");
    expect(() => validateObject({ id: Number.MAX_SAFE_INTEGER + 1 }, fields)).toThrow("Invalid request");
  });

  it("accepts only a single safe decimal cursor", () => {
    const parse = query => optionalIntegerQuery(new Request("http://localhost/?" + query), "before", "Invalid cursor");
    expect(parse("")).toBeNull();
    expect(parse("before=9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
    for (const input of ["", "0", "0x1", "1e2", "-3", "1.0", "9007199254740992", "1&before=2"]) {
      expect(() => parse("before=" + input)).toThrow("Invalid cursor");
    }
  });
});

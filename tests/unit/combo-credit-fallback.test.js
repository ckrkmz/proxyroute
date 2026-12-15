import { describe, expect, it, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";

describe("combo credit fallback", () => {
  it.each([
    ["You have insufficient credits to make this request.", true],
    ["Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.", true],
    // A plain 400 is request-scoped: another member (different provider, different
    // validation) may still serve the request, so the combo advances too.
    ["Bad request", true],
  ])("routes a 400 response correctly: %s", async (message, shouldContinue) => {
    const body = { messages: [{ role: "user", content: "Hello" }] };
    const models = ["cmc/deepseek/deepseek-v4-pro", "mistral/mistral-medium-latest"];
    const failure = Response.json({ error: { message } }, { status: 400 });
    const success = Response.json({ choices: [{ message: { content: "Hello" } }] });
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(success);

    const response = await handleComboChat({
      body, models, handleSingleModel,
      log: { info: vi.fn(), warn: vi.fn() },
      comboName: "credit-fallback", comboStrategy: "fallback",
    });

    expect(response).toBe(shouldContinue ? success : failure);
    expect(handleSingleModel.mock.calls).toEqual(
      (shouldContinue ? models : models.slice(0, 1)).map((model) => [body, model])
    );
  });

  it("returns the first member's own 400 when no member serves the request", async () => {
    const first = Response.json({ error: { message: "Bad request" } }, { status: 400 });
    const second = Response.json({ error: { message: "Unsupported parameter" } }, { status: 400 });
    const handleSingleModel = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const response = await handleComboChat({
      body: { messages: [{ role: "user", content: "Hello" }] },
      models: ["cmc/deepseek/deepseek-v4-pro", "mistral/mistral-medium-latest"],
      handleSingleModel,
      log: { info: vi.fn(), warn: vi.fn() },
      comboName: "credit-fallback", comboStrategy: "fallback",
    });

    expect(response).toBe(first);
    expect(handleSingleModel).toHaveBeenCalledTimes(2);
  });
});

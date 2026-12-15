import { expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { renderChangelogMarkdown } from "@/shared/utils/changelogMarkdown.js";

it("sanitizes active content and keeps ordinary changelog links and formatting", async () => {
  const { window } = new JSDOM();
  try {
    const html = await renderChangelogMarkdown([
      "## Release notes",
      "",
      '<script>sample</script><img src="sample" onerror="sample">',
      "",
      "[Blocked](javascript:sample) and [Release](https://example.test/release)",
    ].join("\n"), window);
    expect(html).not.toMatch(/<script|onerror=|javascript:|<img/i);
    window.document.body.innerHTML = html;
    expect(window.document.querySelector("h2").textContent).toBe("Release notes");
    const links = window.document.querySelectorAll("a[href]");
    expect(links).toHaveLength(1);
    expect(links[0].href).toBe("https://example.test/release");
    expect(links[0].target).toBe("_blank");
    expect(links[0].rel).toBe("noopener noreferrer");
  } finally {
    window.close();
  }
});

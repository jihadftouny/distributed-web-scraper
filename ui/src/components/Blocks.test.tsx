import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Block } from "../types";
import { Blocks } from "./Blocks";

const block = (fields: Partial<Block> & Pick<Block, "type" | "text">): Block => ({ level: null, header: null, rows: null, ...fields });

/** The document page's content, rendered to HTML on the server side of React (no browser needed). */
describe("<Blocks>", () => {
  it("shows each block by its type: headings one level down, lists as items, tables as real tables", () => {
    const html = renderToStaticMarkup(
      <Blocks
        blocks={[
          block({ type: "heading", level: 1, text: "Computer Science" }),
          block({ type: "paragraph", text: "Courses in AI." }),
          block({ type: "list", text: "CS 106A\nCS 106B" }),
          block({ type: "table", text: "", header: ["Course", "Credits"], rows: [["CS 221", "3"]] }),
        ]}
      />,
    );
    expect(html).toContain('<h2 class="mt-4">Computer Science</h2>');
    expect(html).toContain("<p>Courses in AI.</p>");
    expect(html).toContain("<ul><li>CS 106A</li><li>CS 106B</li></ul>");
    expect(html).toContain('<thead class="table-light"><tr><th scope="col">Course</th><th scope="col">Credits</th></tr></thead>');
    expect(html).toContain("<tbody><tr><td>CS 221</td><td>3</td></tr></tbody>");
  });

  it("a table without a header row has no <thead>", () => {
    const html = renderToStaticMarkup(<Blocks blocks={[block({ type: "table", text: "", header: [], rows: [["a", "b"]] })]} />);
    expect(html).not.toContain("<thead");
  });

  it("text from a crawled page is escaped, never read as HTML", () => {
    const html = renderToStaticMarkup(<Blocks blocks={[block({ type: "paragraph", text: '<script>alert("x")</script>' })]} />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

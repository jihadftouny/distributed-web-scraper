import { headingTag, listItems } from "../format";
import type { Block } from "../types";

/**
 * A document's cleaned content, block by block in page order (ADR-009):
 * headings, paragraphs, lists, and tables as real tables. Every text goes in
 * as a React child, so React escapes it: nothing from a crawled page is ever
 * read as HTML.
 */
export function Blocks({ blocks }: { blocks: Block[] }) {
  if (blocks.length === 0) return <p className="text-body-secondary">No content blocks in this version.</p>;
  return (
    <div>
      {blocks.map((block, index) => (
        // The blocks never reorder within a version, so their position is a stable key.
        <BlockView key={index} block={block} />
      ))}
    </div>
  );
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case "heading": {
      const Heading = headingTag(block.level);
      return <Heading className="mt-4">{block.text}</Heading>;
    }
    case "paragraph":
      return <p>{block.text}</p>;
    case "list":
      return (
        <ul>
          {listItems(block.text).map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      );
    case "table":
      return <TableBlock header={block.header ?? []} rows={block.rows ?? []} />;
  }
}

function TableBlock({ header, rows }: { header: string[]; rows: string[][] }) {
  return (
    <div className="table-responsive">
      <table className="table table-sm table-bordered">
        {header.length > 0 && (
          <thead className="table-light">
            <tr>
              {header.map((cell, index) => (
                <th key={index} scope="col">
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, index) => (
                <td key={index}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

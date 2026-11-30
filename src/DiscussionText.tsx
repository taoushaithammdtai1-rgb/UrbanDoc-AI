import type { ReactNode } from "react";

export default function DiscussionText({ text, renderInline }: {
  text: string;
  renderInline: (line: string) => ReactNode;
}) {
  const blocks = text.trim().split(/\n\s*\n/);
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
  return <div>
    {blocks.map((block, index) => {
      const lines = block.split("\n");
      const table = lines.length > 2 && lines[0].includes("|") &&
        cells(lines[1]).every((cell) => /^:?-{3,}:?$/.test(cell));
      if (table) return <div key={index} style={{ overflowX: "auto" }}><table>
        <thead><tr>{cells(lines[0]).map((cell, column) => <th key={column} scope="col">{renderInline(cell)}</th>)}</tr></thead>
        <tbody>{lines.slice(2).map((line, row) => <tr key={row}>
          {cells(line).map((cell, column) => <td key={column}>{renderInline(cell)}</td>)}
        </tr>)}</tbody>
      </table></div>;
      if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
        return <ul key={index}>{lines.map((line, row) => <li key={row}>{renderInline(line.replace(/^\s*[-*]\s+/, ""))}</li>)}</ul>;
      }
      if (lines.every((line) => /^\s*\d+\.\s+/.test(line))) {
        return <ol key={index}>{lines.map((line, row) => <li key={row}>{renderInline(line.replace(/^\s*\d+\.\s+/, ""))}</li>)}</ol>;
      }
      const heading = lines[0].match(/^#{1,6}\s+(.+)/);
      if (heading) {
        return <div key={index}><h4>{renderInline(heading[1])}</h4>
          {lines.length > 1 && <p style={{ whiteSpace: "pre-wrap" }}>{renderInline(lines.slice(1).join("\n"))}</p>}
        </div>;
      }
      return <p key={index} style={{ whiteSpace: "pre-wrap" }}>{renderInline(block)}</p>;
    })}
  </div>;
}

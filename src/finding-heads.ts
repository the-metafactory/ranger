export function parseFindingHeads(body: string): RegExpExecArray[] {
 return [...body.matchAll(/^- \*\*\[([^\]\n]+)\]\*\* `([^`\n]+):(\d+)` — (.*)$/gm)];
}

export function gatingFindingHeads(body: string): RegExpExecArray[] {
 return parseFindingHeads(body).filter(head => head[1] === "blocker" || head[1] === "important");
}

import {
  parse,
  print,
  Kind,
  type DocumentNode,
  type OperationDefinitionNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
} from 'graphql';

/**
 * First contract-enforcement layer (jfederico/bigbluebutton#6): read each client
 * operation with a GraphQL parser instead of trusting the stock server's regex
 * handling. This increment covers the two request-side rules:
 *
 *  - A mutation operation may carry only ONE top-level field. An operation with two
 *    mutations is rejected and nothing is forwarded (so neither runs).
 *  - When a document holds several operations, `operationName` chooses which one runs;
 *    the adapter forwards only that operation, so the server cannot run the first by
 *    position.
 *
 * Deferred to the next increment (they need request+response rewriting): converting
 * inline literal arguments to variables, and mapping aliased mutation results.
 *
 * The decision is frame-local and fails open: anything unparseable or unexpected is
 * forwarded verbatim, so legitimate traffic is never broken by the adapter.
 */
export type Decision =
  | { type: 'forward' }
  | { type: 'rewrite'; text: string }
  | { type: 'reject'; id: string; message: string };

const FORWARD: Decision = { type: 'forward' };

export function enforceClientText(text: string): Decision {
  let msg: {
    id?: unknown;
    type?: unknown;
    payload?: { query?: unknown; operationName?: unknown };
  };
  try {
    msg = JSON.parse(text);
  } catch {
    return FORWARD;
  }
  if (!msg || msg.type !== 'subscribe' || typeof msg.payload?.query !== 'string') return FORWARD;

  let doc: DocumentNode;
  try {
    doc = parse(msg.payload.query);
  } catch {
    return FORWARD; // let the server report the syntax error
  }

  const ops = doc.definitions.filter(
    (d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION,
  );
  if (ops.length === 0) return FORWARD;

  const opName = typeof msg.payload.operationName === 'string' ? msg.payload.operationName : undefined;
  const chosen = pickOperation(ops, opName);
  if (!chosen || chosen.operation !== 'mutation') return FORWARD;

  const fields = chosen.selectionSet.selections.length;
  if (fields > 1) {
    const id = String(msg.id);
    return {
      type: 'reject',
      id,
      message:
        `The client contract allows a single mutation per operation; this one has ${fields}. ` +
        `Rejected by the adapter; nothing ran.`,
    };
  }

  if (ops.length > 1) {
    const trimmed: DocumentNode = {
      kind: Kind.DOCUMENT,
      definitions: [chosen, ...usedFragments(doc, chosen)],
    };
    const payload = { ...msg.payload, query: print(trimmed) };
    return { type: 'rewrite', text: JSON.stringify({ ...msg, payload }) };
  }

  return FORWARD;
}

function pickOperation(
  ops: OperationDefinitionNode[],
  opName: string | undefined,
): OperationDefinitionNode | null {
  if (opName) return ops.find((o) => o.name?.value === opName) ?? null;
  return ops.length === 1 ? ops[0]! : null; // ambiguous without operationName: let the server decide
}

/** Fragment definitions reachable from an operation, so a trimmed document still parses. */
function usedFragments(doc: DocumentNode, op: OperationDefinitionNode): FragmentDefinitionNode[] {
  const all = new Map<string, FragmentDefinitionNode>();
  for (const d of doc.definitions) {
    if (d.kind === Kind.FRAGMENT_DEFINITION) all.set(d.name.value, d);
  }
  const used = new Map<string, FragmentDefinitionNode>();
  const walk = (sel: SelectionSetNode | undefined): void => {
    if (!sel) return;
    for (const s of sel.selections) {
      if (s.kind === Kind.FRAGMENT_SPREAD) {
        const f = all.get(s.name.value);
        if (f && !used.has(f.name.value)) {
          used.set(f.name.value, f);
          walk(f.selectionSet);
        }
      } else if (s.kind === Kind.FIELD || s.kind === Kind.INLINE_FRAGMENT) {
        walk(s.selectionSet);
      }
    }
  };
  walk(op.selectionSet);
  return [...used.values()];
}

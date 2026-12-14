import {
  parse,
  print,
  Kind,
  type DocumentNode,
  type OperationDefinitionNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type FieldNode,
  type ArgumentNode,
  type ValueNode,
  type TypeNode,
  type VariableDefinitionNode,
  type VariableNode,
} from 'graphql';

/**
 * Contract-enforcement layer for client operations (jfederico/bigbluebutton#6): read each
 * operation with a GraphQL parser instead of trusting the stock server's regex handling.
 *
 *  - A mutation operation may carry only ONE top-level field; two mutations are rejected and
 *    nothing is forwarded, so neither runs.
 *  - When a document holds several operations, `operationName` chooses which one runs; only
 *    that operation is forwarded, so the server cannot run the first by position.
 *  - Inline literal arguments are converted to variables, so the stock server (which rejects
 *    some inline literals) accepts them.
 *  - An aliased mutation is forwarded under its real field name, and the result is mapped
 *    back under the alias on the way out (see applyAliasToUpstream).
 *
 * Frame-local and fails open: an operation that is unparseable, or carries a literal the
 * adapter cannot type safely (enum/object/null), is forwarded verbatim so nothing breaks.
 */
export type Decision =
  | { type: 'forward' }
  | { type: 'rewrite'; text: string; response?: ResponseAlias }
  | { type: 'reject'; id: string; message: string };

/** Remembered so the mutation's result can be renamed from its field to its alias. */
export interface ResponseAlias {
  id: string;
  field: string;
  alias: string;
}

const FORWARD: Decision = { type: 'forward' };

export function enforceClientText(text: string): Decision {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return FORWARD;
  }
  if (!msg || msg.type !== 'subscribe' || typeof msg.payload?.query !== 'string') return FORWARD;
  const id = String(msg.id);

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

  if (chosen.selectionSet.selections.length > 1) {
    return {
      type: 'reject',
      id,
      message:
        `The client contract allows a single mutation per operation; this one has ` +
        `${chosen.selectionSet.selections.length}. Rejected by the adapter; nothing ran.`,
    };
  }

  const field = chosen.selectionSet.selections.find((s): s is FieldNode => s.kind === Kind.FIELD);
  if (!field) return FORWARD;

  const alias = field.alias?.value;
  const hasAlias = Boolean(alias && alias !== field.name.value);
  const hasInlineLiteral = (field.arguments ?? []).some((a) => a.value.kind !== Kind.VARIABLE);
  const needSelect = ops.length > 1;
  if (!needSelect && !hasAlias && !hasInlineLiteral) return FORWARD; // nothing to normalise

  // Convert inline literal arguments to variables.
  const vars = new Map<string, unknown>(Object.entries(msg.payload.variables ?? {}));
  const used = new Set<string>((chosen.variableDefinitions ?? []).map((v) => v.variable.name.value));
  const synthDefs: VariableDefinitionNode[] = [];
  const newArgs: ArgumentNode[] = [];
  let n = 0;
  for (const arg of field.arguments ?? []) {
    if (arg.value.kind === Kind.VARIABLE) {
      newArgs.push(arg);
      continue;
    }
    const type = graphqlTypeOf(arg.value);
    if (!type) return FORWARD; // cannot type this literal safely: leave the operation untouched
    let name = `_a${++n}`;
    while (used.has(name)) name = `_a${++n}`;
    used.add(name);
    vars.set(name, valueToJs(arg.value));
    synthDefs.push(varDef(name, type));
    newArgs.push({ kind: Kind.ARGUMENT, name: arg.name, value: varRef(name) });
  }

  const newField: FieldNode = { ...field, alias: undefined, arguments: newArgs };
  const newOp: OperationDefinitionNode = {
    ...chosen,
    variableDefinitions: [...(chosen.variableDefinitions ?? []), ...synthDefs],
    selectionSet: { kind: Kind.SELECTION_SET, selections: [newField] },
  };
  const trimmed: DocumentNode = {
    kind: Kind.DOCUMENT,
    definitions: [newOp, ...usedFragments(doc, chosen)],
  };
  const payload = { ...msg.payload, query: print(trimmed), variables: Object.fromEntries(vars) };
  const decision: Decision = { type: 'rewrite', text: JSON.stringify({ ...msg, payload }) };
  if (hasAlias && alias) decision.response = { id, field: field.name.value, alias };
  return decision;
}

/**
 * Rename an aliased mutation's result from its field name to the alias on the way back to the
 * client, and forget the mapping once the operation completes. Non-matching frames pass through.
 */
export function applyAliasToUpstream(text: string, aliasById: Map<string, ResponseAlias>): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return text;
  }
  const id = msg?.id != null ? String(msg.id) : undefined;
  if (!id || !aliasById.has(id)) return text;
  const rec = aliasById.get(id)!;
  let out = text;
  if (msg.type === 'next' && msg.payload?.data && rec.field !== rec.alias && rec.field in msg.payload.data) {
    const data = msg.payload.data as Record<string, unknown>;
    data[rec.alias] = data[rec.field];
    delete data[rec.field];
    out = JSON.stringify(msg);
  }
  if (msg.type === 'complete' || msg.type === 'error') aliasById.delete(id);
  return out;
}

function pickOperation(
  ops: OperationDefinitionNode[],
  opName: string | undefined,
): OperationDefinitionNode | null {
  if (opName) return ops.find((o) => o.name?.value === opName) ?? null;
  return ops.length === 1 ? ops[0]! : null;
}

function varRef(name: string): VariableNode {
  return { kind: Kind.VARIABLE, name: { kind: Kind.NAME, value: name } };
}

function varDef(name: string, type: TypeNode): VariableDefinitionNode {
  return { kind: Kind.VARIABLE_DEFINITION, variable: varRef(name), type };
}

/** Infer a GraphQL type for an inline literal, or null when it cannot be guessed safely. */
function graphqlTypeOf(v: ValueNode): TypeNode | null {
  const named = (name: string): TypeNode => ({ kind: Kind.NAMED_TYPE, name: { kind: Kind.NAME, value: name } });
  switch (v.kind) {
    case Kind.STRING:
      return named('String');
    case Kind.BOOLEAN:
      return named('Boolean');
    case Kind.INT:
      return named('Int');
    case Kind.FLOAT:
      return named('Float');
    case Kind.LIST: {
      const first = v.values[0];
      if (!first) return null;
      const inner = graphqlTypeOf(first);
      return inner ? { kind: Kind.LIST_TYPE, type: inner } : null;
    }
    default:
      return null; // enum / object / null: don't guess a type
  }
}

function valueToJs(v: ValueNode): unknown {
  switch (v.kind) {
    case Kind.STRING:
    case Kind.ENUM:
      return v.value;
    case Kind.BOOLEAN:
      return v.value;
    case Kind.INT:
      return parseInt(v.value, 10);
    case Kind.FLOAT:
      return parseFloat(v.value);
    case Kind.NULL:
      return null;
    case Kind.LIST:
      return v.values.map(valueToJs);
    case Kind.OBJECT:
      return Object.fromEntries(v.fields.map((f) => [f.name.value, valueToJs(f.value)]));
    default:
      return null;
  }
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

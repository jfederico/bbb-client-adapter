import type { CallModeratorCooldown } from './cooldown.js';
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
 * Client-operation enforcement for the contract, applied to `graphql-transport-ws`
 * `subscribe` frames before they reach the stock server.
 *
 * #6 — mutations read with a GraphQL parser:
 *  - single mutation per operation (two mutations are rejected; nothing is forwarded)
 *  - `operationName` chooses which operation of a document runs (only it is forwarded)
 *  - inline literal arguments are converted to variables (so the stock server accepts them)
 *  - an aliased mutation is forwarded under its field name; its result is mapped back to the
 *    alias on the way out (see applyAliasToUpstream)
 *
 * #5 — pre-join by root field, not operation name:
 *  - before the user has joined, a query/subscription selecting only user_current, plugin or
 *    __typename is allowed; if its operation name is not one the stock middleware allows, the
 *    adapter renames it to an allowed one so the server answers it
 *  - a pre-join operation selecting any other field is held until join, then released (the
 *    stock middleware would answer it early when its name happens to be allowlisted)
 *  - the client's userJoinMeeting mutation is flagged (joinId) so the gateway can watch for the
 *    user actually joining before releasing held operations
 *
 * #17/#18 — the meeting's disabledFeatures hold for every path to a feature: with `polls`
 * disabled no pollCreate starts a poll (custom ones included), with `quizzes` disabled no quiz,
 * and with `liveTranscription` disabled userSetSpeechLocale changes nothing. The proposed server
 * accepts the mutation and akka-apps ignores it, so the adapter answers it itself (`true`, as the
 * action would) and does not forward it.
 *
 * #19 — userUnmuteRequestAnswer answers only the caller's own unmute request: naming another
 * user is refused.
 *
 * Frame-local and fails open: anything unparseable, a literal that cannot be typed safely, or a
 * root selection that is not a plain field, is forwarded verbatim so nothing breaks.
 */
export type Decision =
  | { type: 'forward'; joinId?: string }
  | { type: 'rewrite'; text: string; response?: ResponseAlias; joinId?: string }
  | { type: 'reject'; id: string; message: string }
  /** Answer the operation without forwarding it (a mutation the server would accept and ignore). */
  | { type: 'answer'; id: string; data: Record<string, unknown> }
  | { type: 'hold' };

/** What the gateway knows about the connection; unknown values make the checks fail open. */
export interface ClientState {
  joined: boolean;
  /** The connection's own userId, once known (#19). */
  userId?: string;
  /** The meeting's disabled features, once read from the server (#17, #18); null = unknown. */
  disabledFeatures?: Set<string> | null;
  /** The breakout call-moderator cooldown, shared by every connection (#20); none = not enforced. */
  callModerator?: CallModeratorCooldown;
  /** Proposals the server implements itself (issue numbers): the adapter leaves those checks to it. */
  serverChanges?: ReadonlySet<number>;
}

/** Remembered so a mutation's result can be renamed from its field to its alias. */
export interface ResponseAlias {
  id: string;
  field: string;
  alias: string;
}

/** Root fields a client may read before joining (AllowedRootFieldsBeforeJoining). */
const ALLOWED_PREJOIN_FIELDS = new Set(['user_current', 'plugin', '__typename']);

/** Operation names the stock middleware lets through before joining. */
const ALLOWLISTED_NAMES = new Set([
  'getUserInfo',
  'getMeetingEndData',
  'PluginConfigurationQuery',
  'getGuestLobbyInfo',
  'userCurrentSubscription',
  'Patched_userCurrentSubscription',
]);
const REWRITE_NAME = 'userCurrentSubscription';

const FORWARD: Decision = { type: 'forward' };

export function enforceClientText(text: string, state: ClientState): Decision {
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
  if (!chosen) return FORWARD;

  if (chosen.operation === 'mutation') return enforceMutation(msg, doc, ops, chosen, id, state);
  if (state.serverChanges?.has(5)) return FORWARD; // the server decides pre-join access by root field
  return enforcePreJoin(msg, doc, chosen, state.joined);
}

// ---- #6: mutations --------------------------------------------------------

function enforceMutation(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  msg: any,
  doc: DocumentNode,
  ops: OperationDefinitionNode[],
  chosen: OperationDefinitionNode,
  id: string,
  state: ClientState,
): Decision {
  const server = state.serverChanges;
  if (!server?.has(6) && chosen.selectionSet.selections.length > 1) {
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
  // Release held pre-join operations once the server has answered this join (see the gateway),
  // not when it is sent, so the user row exists before a held `user` subscription is evaluated.
  const joinId = field.name.value === 'userJoinMeeting' ? id : undefined;

  const gated = featureGate(field, msg.payload.variables ?? {}, state, id);
  if (gated) return gated;
  // The server reads mutations with a GraphQL parser: forward this one as the client wrote it.
  if (server?.has(6)) return { type: 'forward', joinId };

  const alias = field.alias?.value;
  const hasAlias = Boolean(alias && alias !== field.name.value);
  const hasInlineLiteral = (field.arguments ?? []).some((a) => a.value.kind !== Kind.VARIABLE);
  const needSelect = ops.length > 1;
  if (!needSelect && !hasAlias && !hasInlineLiteral) return { type: 'forward', joinId };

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
    if (!type) return { type: 'forward', joinId }; // cannot type this literal safely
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
  const trimmed: DocumentNode = { kind: Kind.DOCUMENT, definitions: [newOp, ...usedFragments(doc, chosen)] };
  const payload = { ...msg.payload, query: print(trimmed), variables: Object.fromEntries(vars) };
  const decision: Decision = { type: 'rewrite', text: JSON.stringify({ ...msg, payload }), joinId };
  if (hasAlias && alias) decision.response = { id, field: field.name.value, alias };
  return decision;
}

// ---- #17/#18/#19: feature switches and the unmute answer ------------------

/** An argument's value, from the variables or an inline literal; undefined when absent. */
function argValue(field: FieldNode, name: string, vars: Record<string, unknown>): unknown {
  const arg = field.arguments?.find((a) => a.name.value === name);
  if (!arg) return undefined;
  return arg.value.kind === Kind.VARIABLE ? vars[arg.value.name.value] : valueToJs(arg.value);
}

function featureGate(
  field: FieldNode,
  vars: Record<string, unknown>,
  state: ClientState,
  id: string,
): Decision | null {
  const off = state.disabledFeatures;
  const server = state.serverChanges;
  // The server would accept it and do nothing: answer `true` under the name the client asked for.
  const ignored = (): Decision => ({ type: 'answer', id, data: { [field.alias?.value ?? field.name.value]: true } });
  switch (field.name.value) {
    case 'pollCreate':
      if (server?.has(17)) return null;
      if (off?.has('polls')) return ignored();
      if (off?.has('quizzes') && argValue(field, 'quiz', vars) === true) return ignored();
      return null;
    case 'userSetSpeechLocale':
      return !server?.has(18) && off?.has('liveTranscription') ? ignored() : null;
    case 'userUnmuteRequestAnswer': {
      if (server?.has(19)) return null;
      const target = argValue(field, 'userId', vars);
      if (state.userId && typeof target === 'string' && target !== state.userId) {
        return {
          type: 'reject',
          id,
          message: 'userUnmuteRequestAnswer answers only your own unmute request. Rejected by the adapter; nothing ran.',
        };
      }
      return null;
    }
    case 'breakoutRoomCallModerator':
      // #20: within the user's cooldown the server would post nothing; answer `true` and forward nothing.
      if (server?.has(20) || !state.callModerator || !state.userId) return null;
      return state.callModerator.allow(state.userId, Date.now()) ? null : ignored();
    default:
      return null;
  }
}

// ---- #5: pre-join by root field ------------------------------------------

function enforcePreJoin(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  msg: any,
  doc: DocumentNode,
  chosen: OperationDefinitionNode,
  joined: boolean,
): Decision {
  if (joined) return FORWARD; // the pre-join gate only applies before joining

  const roots = rootFieldNames(chosen);
  if (roots === null || roots.length === 0) return FORWARD; // cannot classify safely: fail open
  const allAllowed = roots.every((r) => ALLOWED_PREJOIN_FIELDS.has(r));

  if (!allAllowed) return { type: 'hold' }; // released after join

  const name = chosen.name?.value;
  if (name && ALLOWLISTED_NAMES.has(name)) return FORWARD;

  // Allowed root fields but a name the stock middleware holds: rename it so the server answers.
  const renamed: OperationDefinitionNode = { ...chosen, name: { kind: Kind.NAME, value: REWRITE_NAME } };
  const trimmed: DocumentNode = { kind: Kind.DOCUMENT, definitions: [renamed, ...usedFragments(doc, chosen)] };
  const payload = { ...msg.payload, query: print(trimmed), operationName: REWRITE_NAME };
  return { type: 'rewrite', text: JSON.stringify({ ...msg, payload }) };
}

/** Top-level field names of an operation, or null if a root selection is not a plain field. */
function rootFieldNames(op: OperationDefinitionNode): string[] | null {
  const names: string[] = [];
  for (const sel of op.selectionSet.selections) {
    if (sel.kind !== Kind.FIELD) return null;
    names.push(sel.name.value);
  }
  return names;
}

// ---- response side --------------------------------------------------------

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

// ---- helpers --------------------------------------------------------------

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

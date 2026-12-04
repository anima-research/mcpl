#!/usr/bin/env node
/**
 * Standalone zero-dependency MCPL v0.5 conformance checker for:
 *   - conformance/capability-grant-vectors.json (SPEC.md §§5.1, 5.3, 5.4, 6.2, 6.4, 6.7)
 *   - conformance/event-tag-vectors.json        (SPEC.md §§16.1-16.7)
 *
 * Usage:
 *   node conformance/check-capabilities-and-tags.mjs
 */

import { readFileSync } from 'node:fs';
import { deepStrictEqual, strictEqual } from 'node:assert/strict';

const capVectorsPath = new URL('./capability-grant-vectors.json', import.meta.url);
const tagVectorsPath = new URL('./event-tag-vectors.json', import.meta.url);

const capDoc = JSON.parse(readFileSync(capVectorsPath, 'utf8'));
const tagDoc = JSON.parse(readFileSync(tagVectorsPath, 'utf8'));

// ---------------------------------------------------------------------------
// 1. MCPL v0.5 Capability Tree, Wildcard Matching, Grant Masking & Derivation
// ---------------------------------------------------------------------------

const CAPABILITY_PATHS = [
  'pushEvents',
  'tools',
  'modelInfo',
  'inferenceRequest',
  'inferenceRequest.streaming',
  'inferenceLifecycle',
  'contextHooks.beforeInference.observe',
  'contextHooks.beforeInference.inject.system',
  'contextHooks.beforeInference.inject.beforeUser',
  'contextHooks.beforeInference.inject.afterUser',
  'channels.register',
  'channels.lifecycle',
  'channels.publish',
  'channels.incoming',
  'channels.streaming',
  'channels.acknowledge',
  'channels.typing',
];

const CAPABILITY_PATH_SET = new Set(CAPABILITY_PATHS);
const NOT_ADVERTISED_IN_MCPL = new Set(['tools']);

function buildCapabilityTree(paths) {
  const root = { path: '', isPath: false, children: new Map() };
  for (const p of paths) {
    let node = root;
    const segments = p.split('.');
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      let child = node.children.get(seg);
      if (!child) {
        child = { path: segments.slice(0, i + 1).join('.'), isPath: false, children: new Map() };
        node.children.set(seg, child);
      }
      node = child;
    }
    node.isPath = true;
  }
  return root;
}

const CAPABILITY_TREE = buildCapabilityTree(
  CAPABILITY_PATHS.filter((p) => !NOT_ADVERTISED_IN_MCPL.has(p)),
);

function collectSubtree(node, out) {
  if (node.isPath) out.add(node.path);
  for (const child of node.children.values()) collectSubtree(child, out);
}

function walkAdvertisement(node, value, out) {
  if (value === true) {
    collectSubtree(node, out);
    return;
  }
  if (value === null || value === undefined || value === false || typeof value !== 'object') return;
  if (node.isPath) out.add(node.path);
  for (const [member, child] of node.children) {
    if (!Object.prototype.hasOwnProperty.call(value, member)) continue;
    walkAdvertisement(child, value[member], out);
  }
}

function advertisedFromInitialize(caps) {
  const out = new Set();
  const mcpl = caps?.experimental?.mcpl;
  if (mcpl && typeof mcpl === 'object') {
    walkAdvertisement(CAPABILITY_TREE, mcpl, out);
  }
  if (caps && caps.tools !== undefined && caps.tools !== null) {
    out.add('tools');
  }
  return [...out].sort();
}

/**
 * SPEC §5.4: '*' matches exactly one path segment, and segment counts MUST be equal.
 */
function capabilityPatternMatches(pattern, path) {
  if (typeof pattern !== 'string' || typeof path !== 'string' || pattern.length === 0 || path.length === 0) {
    return false;
  }
  if (pattern === path) return true;
  const patSegs = pattern.split('.');
  const pathSegs = path.split('.');
  if (patSegs.length !== pathSegs.length) return false;
  for (let i = 0; i < patSegs.length; i++) {
    if (patSegs[i] !== '*' && patSegs[i] !== pathSegs[i]) return false;
  }
  return true;
}

function capabilityGranted(effectiveCapabilities, path) {
  if (!Array.isArray(effectiveCapabilities)) return false;
  return effectiveCapabilities.some((entry) => capabilityPatternMatches(entry, path));
}

function computeGrantMask(advertisedCaps, hostAllowPatterns) {
  const advertised = advertisedFromInitialize(advertisedCaps);
  const effective = [];
  const denied = [];
  for (const path of advertised) {
    if (capabilityGranted(hostAllowPatterns, path)) effective.push(path);
    else denied.push(path);
  }
  return { effective, denied };
}

function applyFeatureSetsUpdate(previous, params, form) {
  const prev = previous ?? {
    effectiveCapabilities: [],
    enabledFeatureSets: null,
    disabledFeatureSets: [],
    ready: false,
  };
  const effSet = new Set(params.effectiveCapabilities ?? []);
  const conflicts = (params.deniedCapabilities ?? []).filter((d) => effSet.has(d));

  if (form === 'notification') {
    const discarded = [];
    for (const field of ['effectiveCapabilities', 'deniedCapabilities', 'enabled']) {
      if (params[field] !== undefined) discarded.push(field);
    }
    return {
      state: {
        effectiveCapabilities: [...prev.effectiveCapabilities],
        enabledFeatureSets: prev.enabledFeatureSets ? [...prev.enabledFeatureSets] : null,
        disabledFeatureSets: [...new Set([...prev.disabledFeatureSets, ...(params.disabled ?? [])])],
        ready: prev.ready,
      },
      malformed: false,
      conflicts,
      discarded,
    };
  }

  if (conflicts.length > 0) {
    return {
      state: {
        effectiveCapabilities: [],
        enabledFeatureSets: prev.enabledFeatureSets ? [...prev.enabledFeatureSets] : null,
        disabledFeatureSets: [...prev.disabledFeatureSets],
        ready: false,
      },
      malformed: true,
      conflicts,
      discarded: [],
    };
  }

  return {
    state: {
      effectiveCapabilities: [...(params.effectiveCapabilities ?? [])],
      enabledFeatureSets: params.enabled !== undefined ? [...params.enabled] : null,
      disabledFeatureSets: [...(params.disabled ?? [])],
      ready: true,
    },
    malformed: false,
    conflicts: [],
    discarded: [],
  };
}

function deriveFeatureSets(featureSets, effectiveCapabilities) {
  const enabled = [];
  const disabled = {};
  for (const [name, decl] of Object.entries(featureSets ?? {})) {
    const uses = decl?.uses;
    if (!Array.isArray(uses) || uses.length === 0) {
      disabled[name] = { reason: 'invalid_uses', missingCapabilities: [] };
      continue;
    }
    const unrecognized = uses.filter((u) => typeof u !== 'string' || !CAPABILITY_PATH_SET.has(u)).map(String);
    if (unrecognized.length > 0) {
      disabled[name] = { reason: 'invalid_uses', missingCapabilities: unrecognized };
      continue;
    }
    const missing = uses.filter((u) => !capabilityGranted(effectiveCapabilities, u));
    if (missing.length > 0) {
      disabled[name] = { reason: 'capability_denied', missingCapabilities: missing };
      continue;
    }
    enabled.push(name);
  }
  return { enabled, disabled };
}

// ---------------------------------------------------------------------------
// 2. MCPL v0.5 Event Tag Validation, Normative Closure & Treatment Matching
// ---------------------------------------------------------------------------

const RESERVED_NAMESPACES = new Set(['chat', 'mcpl', 'surface']);
const ATTENTION_TAGS = new Set(['chat:addressed', 'surface:turn', 'surface:alert']);

const NORMATIVE_CORE_IMPLIES = {
  'chat:mention': ['chat:addressed'],
  'chat:reply': ['chat:addressed'],
  'chat:dm': ['chat:addressed', 'chat:private'],
};

const TAG_TOKEN_RE = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * SPEC §16.1: `namespace:value` or faceted `namespace:key=value`.
 * Producers MUST NOT emit un-namespaced tags.
 */
function validateEventTag(tag) {
  if (typeof tag !== 'string' || tag.length === 0 || /\s/.test(tag)) {
    return { valid: false };
  }
  const colonIdx = tag.indexOf(':');
  if (colonIdx <= 0 || colonIdx === tag.length - 1) return { valid: false };
  // Must have exactly one namespace separator before value/facet
  const namespace = tag.slice(0, colonIdx);
  const rest = tag.slice(colonIdx + 1);
  if (!TAG_TOKEN_RE.test(namespace)) return { valid: false };

  const eqIdx = rest.indexOf('=');
  if (eqIdx === -1) {
    if (!TAG_TOKEN_RE.test(rest)) return { valid: false };
  } else {
    const key = rest.slice(0, eqIdx);
    const val = rest.slice(eqIdx + 1);
    if (!key || !val || !TAG_TOKEN_RE.test(key) || !TAG_TOKEN_RE.test(val)) {
      return { valid: false };
    }
  }
  return { valid: true, namespace, reserved: RESERVED_NAMESPACES.has(namespace) };
}

/**
 * SPEC §16.3: Normative core closure + optional explicitly accepted implies +
 * mutual exclusion (drop `chat:ambient` whenever `chat:addressed` is present).
 */
function expandEventTags(tags, acceptedImplies = {}) {
  const merged = {};
  for (const [k, v] of Object.entries(NORMATIVE_CORE_IMPLIES)) merged[k] = [...v];
  for (const [k, v] of Object.entries(acceptedImplies)) {
    merged[k] = [...new Set([...(merged[k] ?? []), ...v])];
  }

  const out = new Set();
  const stack = [...tags];
  while (stack.length > 0) {
    const t = stack.pop();
    if (out.has(t)) continue;
    out.add(t);
    for (const next of merged[t] ?? []) {
      if (!out.has(next)) stack.push(next);
    }
  }

  // §16.3 Mutual exclusion: chat:addressed beats chat:ambient; chat:system untouched.
  if (out.has('chat:addressed')) {
    out.delete('chat:ambient');
  }

  return [...out].sort();
}

function tagGlobMatches(pattern, tag) {
  if (pattern === '*') return true;
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -1); // includes ':'
    return tag.startsWith(prefix);
  }
  if (!pattern.includes('*')) return pattern === tag;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(tag);
}

function ruleDecidesEvent(rule) {
  if (rule.source && rule.source !== '*') return true;
  if (rule.channel && rule.channel !== '*') return true;
  const patterns = [...(rule.tagsAny ?? []), ...(rule.tagsAll ?? [])];
  return patterns.some((p) => typeof p === 'string' && p !== '*');
}

function evaluateTreatment(emittedTags, source, channel, consumerRules, hostDefault) {
  const expanded = expandEventTags(emittedTags);
  const isAttention = expanded.some((t) => ATTENTION_TAGS.has(t));

  for (const rule of consumerRules) {
    if (rule.source && rule.source !== '*' && rule.source !== source) continue;
    if (rule.channel && rule.channel !== '*' && rule.channel !== channel) continue;
    if (rule.tagsAny && !rule.tagsAny.some((p) => expanded.some((t) => tagGlobMatches(p, t)))) continue;
    if (rule.tagsAll && !rule.tagsAll.every((p) => expanded.some((t) => tagGlobMatches(p, t)))) continue;
    if (rule.tagsNone && rule.tagsNone.some((p) => expanded.some((t) => tagGlobMatches(p, t)))) continue;
    return {
      behavior: rule.behavior,
      decided: ruleDecidesEvent(rule),
      isAttention,
    };
  }

  return { behavior: hostDefault, decided: false, isAttention };
}

// ---------------------------------------------------------------------------
// 3. Execute all vectors
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;

function check(label, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`FAIL [${label}]: ${err.message}`);
  }
}

check('vocabulary-matches-spec-6.2', () => {
  deepStrictEqual(capDoc.vocabulary, CAPABILITY_PATHS);
});

for (const v of capDoc.patternMatchVectors) {
  check(`pattern:${v.name}`, () => {
    strictEqual(capabilityPatternMatches(v.pattern, v.path), v.expected);
  });
}

for (const v of capDoc.advertisementVectors) {
  check(`advertisement:${v.name}`, () => {
    deepStrictEqual(advertisedFromInitialize(v.initializeCapabilities), v.expectedPaths);
  });
}

for (const v of capDoc.grantMaskVectors) {
  check(`grantMask:${v.name}`, () => {
    const { effective, denied } = computeGrantMask(v.advertised, v.hostAllowPatterns);
    deepStrictEqual(effective, v.expectedEffective);
    deepStrictEqual(denied, v.expectedDenied);
    for (const c of v.checks) {
      strictEqual(capabilityGranted(effective, c.path), c.granted, `grant check for ${c.path}`);
    }
  });
}

for (const v of capDoc.policyUpdateVectors) {
  check(`policyUpdate:${v.name}`, () => {
    const res = applyFeatureSetsUpdate(v.previous, v.params, v.form);
    strictEqual(res.malformed, v.expectedMalformed);
    strictEqual(res.state.ready, v.expectedReady);
    deepStrictEqual(res.state.effectiveCapabilities, v.expectedEffective);
    if (v.expectedEnabled !== undefined) {
      deepStrictEqual(res.state.enabledFeatureSets, v.expectedEnabled);
    }
    if (v.expectedDisabled !== undefined) {
      deepStrictEqual(res.state.disabledFeatureSets, v.expectedDisabled);
    }
    if (v.expectedConflicts !== undefined) {
      deepStrictEqual(res.conflicts, v.expectedConflicts);
    }
    if (v.expectedDiscarded !== undefined) {
      deepStrictEqual(res.discarded, v.expectedDiscarded);
    }
  });
}

for (const v of capDoc.featureSetDerivationVectors) {
  check(`featureSetDerivation:${v.name}`, () => {
    const res = deriveFeatureSets(v.featureSets, v.effectiveCapabilities);
    deepStrictEqual(res.enabled, v.expectedEnabled);
    deepStrictEqual(res.disabled, v.expectedDisabled);
  });
}

check('core-chat-vocabulary-all-valid-and-reserved', () => {
  strictEqual(tagDoc.coreChatVocabulary.length, 24);
  for (const t of tagDoc.coreChatVocabulary) {
    const r = validateEventTag(t);
    strictEqual(r.valid, true, `core tag ${t}`);
    strictEqual(r.namespace, 'chat');
    strictEqual(r.reserved, true);
  }
});

for (const v of tagDoc.syntaxVectors) {
  check(`tagSyntax:${v.name}`, () => {
    const res = validateEventTag(v.tag);
    strictEqual(res.valid, v.valid);
    if (v.valid) {
      strictEqual(res.namespace, v.namespace);
      strictEqual(res.reserved, v.reserved);
    }
  });
}

for (const v of tagDoc.closureVectors) {
  check(`tagClosure:${v.name}`, () => {
    // Unaccepted producer implies MUST NOT be passed to expandEventTags (SPEC §16.3).
    const expanded = expandEventTags(v.input, v.acceptedImplies);
    deepStrictEqual(expanded, v.expected);
  });
}

for (const v of tagDoc.treatmentVectors) {
  check(`tagTreatment:${v.name}`, () => {
    // Unaccepted suggestedTreatment MUST NOT be applied automatically (SPEC §16.5).
    const res = evaluateTreatment(v.emittedTags, v.source, v.channel, v.consumerRules, v.hostDefault);
    deepStrictEqual(res.behavior, v.expectedBehavior);
    strictEqual(res.decided, v.expectedDecided);
    strictEqual(res.isAttention, v.expectedIsAttention);
  });
}

if (failed > 0) {
  console.error(`MCPL CAPABILITIES & TAGS CONFORMANCE FAILED (${passed} passed, ${failed} failed)`);
  process.exit(1);
}

console.log(`MCPL CAPABILITIES & TAGS CONFORMANCE OK (${passed} checks passed, 0 failed)`);

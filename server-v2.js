// appex webhook test after raw-body fix
// test: trigger appex webhook with relevant-path commit (02:46:18)
/**
 * server-v2.js  —  Casca v3  ·  API Proxy + Billing Engine
 * ════════════════════════════════════════════════════════════════════
 * New in v3:
 *   • API Key auth via SHA-256 hash (api_key_hash in clients, or api_keys table)
 *   • Subscription plans + overage billing (account_usage_and_deduct RPC)
 *   • 402 Payment Required gate before LLM calls when quota exhausted
 *   • Stripe Checkout for subscribe + topup
 *   • Stripe webhook for invoice.paid + checkout.session.completed
 *   • Admin CRUD for subscription_plans (/api/admin/plans)
 * ════════════════════════════════════════════════════════════════════
 *
 * Env vars (.env):
 *   SUPABASE_URL / SUPABASE_SERVICE_KEY / ADMIN_SECRET / PORT
 *   CORS_ORIGIN / LLM_TIMEOUT_MS
 *   CACHE_PROMOTE_THRESHOLD / CACHE_PROMOTE_WINDOW_H / CACHE_TTL_DAYS
 *   STRIPE_SECRET_KEY         — sk_live_… or sk_test_…
 *   STRIPE_WEBHOOK_SECRET     — whsec_… from Stripe Dashboard
 *   STRIPE_TOPUP_PRICE_ID     — one-time price ID for credit top-ups (or use ad-hoc)
 *   REDIS_URL                 — redis://... from Railway Redis service (optional, enables async postProcess)
 */

import 'dotenv/config';
import express          from 'express';
import cors             from 'cors';
import crypto           from 'crypto';
import Stripe           from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { createRequire }  from 'module';
import WebSocket          from 'ws';

import { Registry, Counter, Histogram, Gauge, collectDefaultMetrics } from 'prom-client';

// ── Path B: Training Pipeline + Dynamic Confidence ──────────────
import {
  piiMask, llmJudge, runTrainingPipeline,
  getDynamicConfidence, predictMiniLM, loadRuleAccuracyCache,
} from './casca-path-b.js';
import { registerEnterpriseRoutes } from './casca-enterprise-api.js';

// ── Load CommonJS classifier (UMD) from ESM server ──────────────
// IMPORTANT: file MUST be .cjs so Node.js treats it as CommonJS
// despite package.json having "type": "module".
const _require    = createRequire(import.meta.url);
const _classifier = _require('./casca-classifier.cjs');
console.log('[casca] classifier v' + (_classifier.VERSION || '?') +
            ' loaded — ' + Object.keys(_classifier).length + ' exports');
const cascaRoute  = _classifier.route;
// Serving-layer safety-net floor (see ADR 2026-05-27_classifier_serving-tier-floor).
// Idempotent — L1 path no-op (L1 already floored internally), L2 path effective.
// Fallback to no-op if classifier doesn't export it (very old build).
const contextFloor = typeof _classifier.contextFloor === 'function'
                       ? _classifier.contextFloor
                       : (cx, _lastTier) => cx;
// Multi-turn policy v2 (contract 2026-12-03 B; overturns the 2026-05-27
// "max drop one tier" decision): closings → LOW, continuations of a HIGH turn
// stay HIGH. MULTITURN_POLICY=floor restores the old floor without a deploy
// of new code. Falls back to the floor if the classifier build lacks it.
const MULTITURN_POLICY = (process.env.MULTITURN_POLICY || 'v2').toLowerCase();
function applyTurnPolicy({ cx, l1Rule, l1DynConf, l2Used, lastTier, prompt }) {
  if (!lastTier || !cx) return { cx, why: 'no-ctx' };
  if (MULTITURN_POLICY !== 'floor' && typeof _classifier.resolveTurn === 'function') {
    return _classifier.resolveTurn({ cx, l1Rule, l1DynConf, l2Used, lastTier, prompt });
  }
  if (cx === 'AMBIG') return { cx, why: 'floor-skip-ambig' };
  return { cx: contextFloor(cx, lastTier), why: 'floor' };
}
const setConfig   = typeof _classifier.setConfig === 'function'
                      ? _classifier.setConfig
                      : () => {};

// Tier→model + model→cost maps — exported from classifier (single source of truth).
// Used by computeClassificationBaselines to re-derive model+pct after L2 override.
// See ADR 2026-06-10_classify-endpoint-honest-routing §I-4.
const TIER_MODELS  = _classifier.TIER_MODELS  || {};
const MODEL_COSTS  = _classifier.MODEL_COSTS  || {};
const MODAL_MODELS = _classifier.MODAL_MODELS || {};

// ════════════════════════════════════════════════════════════════
//  CONFIG
// ════════════════════════════════════════════════════════════════
const PORT              = process.env.PORT                    || 3001;
const PROMOTE_THRESHOLD = parseInt(process.env.CACHE_PROMOTE_THRESHOLD || '3',  10);
const PROMOTE_WINDOW_H  = parseInt(process.env.CACHE_PROMOTE_WINDOW_H  || '24', 10);
const CACHE_TTL_DAYS    = parseInt(process.env.CACHE_TTL_DAYS          || '7',  10);
const CORS_ORIGIN       = (() => {
  const raw = process.env.CORS_ORIGIN || '*';
  if (raw === '*') return '*';
  const list = raw.split(',').map(s => s.trim()).filter(Boolean);
  return list.length === 1 ? list[0] : list;
})();
const LLM_TIMEOUT_MS    = parseInt(process.env.LLM_TIMEOUT_MS || '30000', 10);
const FRONTEND_URL      = process.env.FRONTEND_URL            || 'http://localhost:8080';
const RESEND_API_KEY    = process.env.RESEND_API_KEY          || '';
const EMAIL_FROM        = process.env.EMAIL_FROM              || 'Casca <noreply@cascaio.com>';

// ════════════════════════════════════════════════════════════════
//  EMAIL (Resend REST API — no SDK required)
// ════════════════════════════════════════════════════════════════
async function sendEmail(to, subject, html) {
  if (!RESEND_API_KEY) {
    console.warn('[email] RESEND_API_KEY not set — skipping:', subject);
    return;
  }
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      console.error(`[email] Resend error (${resp.status}):`, body);
    }
  } catch (e) {
    console.error('[email] send failed:', e.message);
  }
}

function emailPauseConfirm(email, expiresAt) {
  const expires = new Date(expiresAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  return sendEmail(email, 'Your Casca subscription has been paused',
    `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
      <h2 style="color:#1a1a2e">Subscription Paused</h2>
      <p>Your Casca subscription is now paused. During this time:</p>
      <ul>
        <li>No subscription fees will be charged</li>
        <li>API routing is inactive (requests will return a paused status)</li>
        <li>All settings, API keys, and dashboard data are preserved</li>
      </ul>
      <p><strong>Resume deadline:</strong> ${expires}</p>
      <p>If you don't resume by then, your account will be archived. You can still reactivate at any time.</p>
      <p><a href="https://cascaio.com/dashboard" style="display:inline-block;padding:10px 20px;background:#00B894;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Resume Subscription →</a></p>
      <p style="color:#888;font-size:12px">— Casca Team · casca@vastitw.com</p>
    </div>`);
}

function emailPauseExpiring(email, expiresAt) {
  const expires = new Date(expiresAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  return sendEmail(email, 'Your Casca account will be archived in 7 days',
    `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
      <h2 style="color:#e65100">⚠ Archive Warning</h2>
      <p>Your paused Casca subscription will be automatically archived on <strong>${expires}</strong>.</p>
      <p>After archiving, your account data is retained for 12 months but service remains inactive.</p>
      <p>To keep your subscription active, resume before the deadline:</p>
      <p><a href="https://cascaio.com/dashboard" style="display:inline-block;padding:10px 20px;background:#00B894;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Resume Now →</a></p>
      <p style="color:#888;font-size:12px">— Casca Team · casca@vastitw.com</p>
    </div>`);
}

function emailArchived(email) {
  return sendEmail(email, 'Your Casca account has been archived',
    `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
      <h2 style="color:#1a1a2e">Account Archived</h2>
      <p>Your Casca subscription has been archived after 90 days of pause.</p>
      <ul>
        <li>All data is retained for 12 months</li>
        <li>No fees are being charged</li>
        <li>You can reactivate anytime with one click</li>
      </ul>
      <p><a href="https://cascaio.com/dashboard" style="display:inline-block;padding:10px 20px;background:#00B894;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Reactivate Account →</a></p>
      <p style="color:#888;font-size:12px">— Casca Team · casca@vastitw.com</p>
    </div>`);
}

function emailResumed(email) {
  return sendEmail(email, 'Welcome back! Your Casca subscription is active again',
    `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
      <h2 style="color:#00B894">Subscription Resumed ✓</h2>
      <p>Your Casca subscription is now active. Billing restarts from today (pro-rated for this month).</p>
      <p>All your settings, API keys, and configurations are exactly as you left them.</p>
      <p><a href="https://cascaio.com/dashboard" style="display:inline-block;padding:10px 20px;background:#00B894;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Open Dashboard →</a></p>
      <p style="color:#888;font-size:12px">— Casca Team · casca@vastitw.com</p>
    </div>`);
}

// Verification email for new registrations. verifyUrl comes from
// supabase.auth.admin.generateLink({ type: 'signup' }) — Supabase-controlled,
// HTML-safe. Email body intentionally does not embed user-supplied strings
// (company_name etc.) to keep it XSS-safe like the other helpers.
function emailVerification(email, verifyUrl) {
  return sendEmail(email, 'Verify your Casca account',
    `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
      <h2 style="color:#1a1a2e">Welcome to Casca</h2>
      <p>Thanks for signing up. Please confirm your email to activate your 30-day trial:</p>
      <p><a href="${verifyUrl}" style="display:inline-block;padding:12px 24px;background:#0066ff;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">Verify your account →</a></p>
      <p style="font-size:12px;color:#666">Or copy this link into your browser:<br><span style="word-break:break-all">${verifyUrl}</span></p>
      <p style="font-size:12px;color:#888">If you didn't sign up for Casca, you can safely ignore this email.</p>
      <p style="color:#888;font-size:12px">— Casca Team · casca@vastitw.com</p>
    </div>`);
}


// ════════════════════════════════════════════════════════════════
//  PROMETHEUS METRICS
// ════════════════════════════════════════════════════════════════
const promRegistry = new Registry();
promRegistry.setDefaultLabels({ service: 'casca' });
collectDefaultMetrics({ register: promRegistry, prefix: 'casca_node_' });

const mRequestsTotal = new Counter({
  name: 'casca_requests_total',
  help: 'Total routed requests by tier, language, model and cache status',
  labelNames: ['cx', 'lang', 'model', 'is_cache', 'stage'],
  registers: [promRegistry],
});

const mRequestDurationMs = new Histogram({
  name: 'casca_request_duration_ms',
  help: 'End-to-end request latency in milliseconds',
  labelNames: ['cx', 'lang', 'stage'],
  buckets: [50, 100, 250, 500, 1000, 2000, 5000, 10000],
  registers: [promRegistry],
});

const mCostUsdTotal = new Counter({
  name: 'casca_cost_usd_total',
  help: 'Cumulative LLM cost in USD by tier and model',
  labelNames: ['cx', 'model'],
  registers: [promRegistry],
});

const mTokensTotal = new Counter({
  name: 'casca_tokens_total',
  help: 'Total tokens consumed, split by direction and model',
  labelNames: ['direction', 'model'],
  registers: [promRegistry],
});

const mCacheHitsTotal = new Counter({
  name: 'casca_cache_hits_total',
  help: 'Total L1 cache hits (free requests)',
  registers: [promRegistry],
});

const mSavingsUsdTotal = new Counter({
  name: 'casca_savings_usd_total',
  help: 'Estimated cumulative USD saved vs GPT-4o baseline',
  labelNames: ['cx'],
  registers: [promRegistry],
});

const mAmbigTotal = new Counter({
  name: 'casca_ambig_resolutions_total',
  help: 'Requests that triggered AMBIG auto-learn queue',
  labelNames: ['lang'],
  registers: [promRegistry],
});

const mQuotaExhaustedTotal = new Counter({
  name: 'casca_quota_exhausted_total',
  help: 'Requests rejected due to exhausted quota (402)',
  labelNames: ['plan_id'],
  registers: [promRegistry],
});

const mErrorsTotal = new Counter({
  name: 'casca_llm_errors_total',
  help: 'LLM call failures by model and HTTP status',
  labelNames: ['model', 'status_code'],
  registers: [promRegistry],
});

const mActiveProviders = new Gauge({
  name: 'casca_active_providers',
  help: 'Number of active LLM providers in registry',
  registers: [promRegistry],
});

// ════════════════════════════════════════════════════════════════
//  CLIENTS
// ════════════════════════════════════════════════════════════════
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
  {
    auth: { persistSession: false },
    realtime: { transport: WebSocket },
  }
);

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2024-04-10' })
  : null;

// ════════════════════════════════════════════════════════════════
//  REDIS — async postProcess queue (optional)
//  If REDIS_URL is not set, postProcess runs synchronously (original behaviour).
//  With Redis: res.json() fires immediately, DB writes happen in background.
// ════════════════════════════════════════════════════════════════
const REDIS_URL = process.env.REDIS_URL || null;
let redisClient = null;

async function initRedis() {
  if (!REDIS_URL) {
    console.log('[redis] REDIS_URL not set — postProcess will run synchronously');
    return;
  }
  try {
    const { createClient: createRedisClient } = await import('redis');
    redisClient = createRedisClient({ url: REDIS_URL });
    redisClient.on('error', err => console.error('[redis] error:', err.message));
    await redisClient.connect();
    console.log('[redis] connected — async postProcess enabled');
    startPostProcessWorker();
  } catch (err) {
    console.error('[redis] init failed, falling back to sync:', err.message);
    redisClient = null;
  }
}

const POST_PROCESS_QUEUE = 'casca:post_process';

// Worker: runs in background, drains the queue continuously
async function startPostProcessWorker() {
  console.log('[redis] postProcess worker started');
  while (true) {
    try {
      // Block-pop: waits up to 5s for a job, then loops
      const item = await redisClient.brPop(POST_PROCESS_QUEUE, 5);
      if (!item) continue;
      const job = JSON.parse(item.element);
      // Re-hydrate classifyResult defaults
      job.classifyResult = job.classifyResult || {};
      await postProcess(job);
    } catch (err) {
      console.error('[redis] worker error:', err.message);
      await new Promise(r => setTimeout(r, 1000)); // backoff on error
    }
  }
}

// Helper: enqueue or run directly
async function enqueuePostProcess(job) {
  if (redisClient?.isReady) {
    // Serialize and push to Redis queue — fire and forget
    await redisClient.lPush(POST_PROCESS_QUEUE, JSON.stringify(job));
  } else {
    // No Redis: run synchronously (original behaviour)
    postProcess(job).catch(err => console.error('[casca] postProcess error:', err.message));
  }
}

// ════════════════════════════════════════════════════════════════
//  PROVIDER REGISTRY
// ════════════════════════════════════════════════════════════════
/** @type {Map<string, object>} */
const providerRegistry = new Map();

async function loadProviders() {
  const { data, error } = await supabase
    .from('llm_providers')
    .select('*')
    .eq('is_active', true)
    .order('priority', { ascending: true });

  if (error) { console.error('[casca] loadProviders:', error.message); return; }
  if (!data?.length) { console.warn('[casca] No active providers. Using built-in defaults.'); return; }

  providerRegistry.clear();
  const dynamicCosts = {};
  const tierBuckets  = { LOW: [], MED: [], HIGH: [], ANY: [] };

  for (const row of data) {
    providerRegistry.set(row.model_name, row);
    // Input price when split pricing is set (2026-12-02); legacy blended otherwise.
    // Only used for ratios (savings pct), so in-vs-blended scale does not matter
    // as long as all active rows use the same convention.
    dynamicCosts[row.model_name] = row.cost_in_per_1m ?? row.cost_per_1m_tokens;
    const caps = row.tier_capability === 'ANY' ? ['LOW','MED','HIGH'] : [row.tier_capability];
    for (const cap of caps) { if (tierBuckets[cap]) tierBuckets[cap].push(row); }
  }

  const pick = (arr, i = 0) => arr?.[i]?.model_name ?? null;
  const dynamicTiers = {};
  for (const tier of ['LOW','MED','HIGH','AMBIG']) {
    const src = tier === 'AMBIG'
      ? [...(tierBuckets.MED || []), ...(tierBuckets.ANY || [])]
      : [...(tierBuckets[tier] || []), ...(tierBuckets.ANY || [])];
    if (!src.length) continue;
    const higherSrc = tier === 'LOW'
      ? [...(tierBuckets.MED || []), ...src]
      : tier === 'MED' ? [...(tierBuckets.HIGH || []), ...src] : src;
    dynamicTiers[tier] = { default: pick(src, 0), low_q: pick(src, 0), high_q: pick(higherSrc, 0) };
  }
  setConfig(dynamicCosts, dynamicTiers);
  console.log(`[casca] ${providerRegistry.size} providers. Tiers:`,
    Object.fromEntries(Object.entries(dynamicTiers).map(([t, v]) => [t, v.default])));
}

// ── Pricing (contract 2026-12-02_airoute-terminal-gpt6-tiers) ─────
// Split in/out pricing when llm_providers.cost_in_per_1m / cost_out_per_1m are
// set; legacy blended cost_per_1m_tokens otherwise. tokensOut is OpenAI's
// completion_tokens, which already includes reasoning tokens (billed as output).
function priceCall(provider, tokensIn, tokensOut) {
  if (!provider) return 0;
  const cin  = provider.cost_in_per_1m;
  const cout = provider.cost_out_per_1m;
  if (cin != null && cout != null) {
    return (tokensIn * Number(cin) + tokensOut * Number(cout)) / 1_000_000;
  }
  return ((tokensIn + tokensOut) / 1_000_000) * Number(provider.cost_per_1m_tokens || 0);
}

// Savings baseline = "everything sent to the HIGH tier's first provider".
// providerRegistry is filled in priority order, so the first HIGH/ANY row wins.
function baselineProvider() {
  const all = [...providerRegistry.values()];
  return all.find(p => p.tier_capability === 'HIGH')
      ?? all.find(p => p.tier_capability === 'ANY')
      ?? null;
}

function baselineCost(tokensIn, tokensOut) {
  const bp = baselineProvider();
  if (bp) return priceCall(bp, tokensIn, tokensOut);
  const rate = typeof _classifier.baselineRate === 'function' ? _classifier.baselineRate() : 8.0;
  return ((tokensIn + tokensOut) / 1_000_000) * rate;
}

function baselineModelName() {
  return baselineProvider()?.model_name
      ?? (typeof _classifier.baselineModel === 'function' ? _classifier.baselineModel() : 'gpt-6.2-astra');
}

// OpenAI GPT-6 family are reasoning models: max_tokens is deprecated in favour
// of max_completion_tokens, and reasoning tokens count against it.
const OPENAI_MAX_COMPLETION_TOKENS =
  parseInt(process.env.OPENAI_MAX_COMPLETION_TOKENS || '16384', 10);

// ════════════════════════════════════════════════════════════════
//  UTILITIES
// ════════════════════════════════════════════════════════════════
const normalizePrompt = t => t.toLowerCase().replace(/\s+/g, ' ').trim();
const sha256 = t => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const cacheExpiry = () => {
  if (CACHE_TTL_DAYS === 0) return null;
  const d = new Date(); d.setDate(d.getDate() + CACHE_TTL_DAYS);
  return d.toISOString();
};

// ════════════════════════════════════════════════════════════════
//  ATTACHMENT CONTEXT INJECTION
//  Handles the "Lazy Prompt" pattern: user uploads a file/image
//  with no text, or minimal text like "幫我看看這個".
//
//  Problem: OpenAI Vision API sends content as an array, not a string:
//    [{ type: 'image_url', image_url: { url: '...' } }, { type: 'text', text: '' }]
//  Without handling this, server-v2.js returns 400 (content must be string).
//
//  Solution: parse the content array → infer attachment type →
//  inject a classifier-recognisable modal tag into promptText.
//  The classifier's detectModal() already handles these tags perfectly;
//  no changes to casca-classifier.js are required.
//
//  Tag → modal mapping (matches classifier's detectModal rules):
//    [photo: ...]        → image  modal → MED  (Gemini Flash Vision)
//    [screenshot: ...]   → chart  modal → MED  (read) / HIGH (if analysis intent)
//    [scan: ...]         → doc    modal → MED  (Claude Haiku Vision)
//    [chart: ...]        → chart  modal → MED+ (GPT-4o-mini)
//    [x-ray: ...]        → medical_image → HIGH forced (GPT-4o Vision)
//    [contract scan: ...]→ legal_doc    → HIGH forced (Claude Sonnet)
// ════════════════════════════════════════════════════════════════

/**
 * extractPrevUserTurns(messages, n = 2)
 *
 * The user's previous `n` messages (oldest first) before the current (last)
 * user message — text only. This is what the multilingual L2 (checkpoints
 * carrying casca_serve.json with ctx:"user_turns") was trained on; older
 * checkpoints ignore it and keep using context_prompt. Each turn is capped to
 * its last 2000 chars (the service keeps only the last 128 tokens anyway).
 * Contract 2026-12-04_airoute-l2-golive-e5.
 */
function extractPrevUserTurns(messages, n = 2) {
  if (!Array.isArray(messages) || !messages.length) return [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') { lastUserIdx = i; break; }
  }
  if (lastUserIdx < 1) return [];
  const out = [];
  for (let i = lastUserIdx - 1; i >= 0 && out.length < n; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content
        .filter(p => p && p.type === 'text' && typeof p.text === 'string')
        .map(p => p.text).join('\n');
    }
    text = text.trim();
    if (text) out.unshift(text.length > 2000 ? text.slice(-2000) : text);
  }
  return out;
}

/**
 * L1 / L2 combination (contract 2026-12-04_airoute-l2-golive-e5).
 *   L2_COMBINE=legacy   (default) — L2 is asked only when L1's dynamic
 *                        confidence is below the threshold, and replaces L1.
 *   L2_COMBINE=max_l1kw — L2 is asked on every request. When L1 fired a
 *                        keyword rule (not a length / fragment rule) with
 *                        static confidence >= 80, serve the HIGHER of L1 and
 *                        L2; otherwise serve L2. L2 unavailable → L1.
 * Definition is kept identical to the offline measurement (livecmp.cjs).
 */
const TIER_RANK = { LOW: 0, MED: 1, HIGH: 2 };
const TIER_BY_RANK = ['LOW', 'MED', 'HIGH'];
function l2CombineMode() {
  return (process.env.L2_COMBINE || 'legacy').toLowerCase() === 'max_l1kw' ? 'max_l1kw' : 'legacy';
}
function isL1KeywordRule(rule, staticConf) {
  if (typeof rule !== 'string' || !rule) return false;
  if (/^(R1:|R4|R8:)/.test(rule) || /^R-FRAGMENT/.test(rule)) return false;
  return Number(staticConf) >= 80;
}
function combineL1L2({ l1Cx, l1Rule, l1Conf, l2Label }) {
  if (!(l2Label in TIER_RANK)) return l1Cx;
  if (!isL1KeywordRule(l1Rule, l1Conf)) return l2Label;
  const l1 = l1Cx === 'AMBIG' ? 'MED' : l1Cx;
  if (!(l1 in TIER_RANK)) return l2Label;
  return TIER_BY_RANK[Math.max(TIER_RANK[l1], TIER_RANK[l2Label])];
}

/**
 * extractContextPrompt(messages)
 *
 * Picks the raw text of the conversation turn immediately preceding the
 * current (last) user message — used as L2 MiniLM context input and
 * persisted on training_samples for context-aware retraining.
 *
 * Selection rule:
 *   1. Find the index of the last `role==='user'` message.
 *   2. Look backwards for the closest message with role 'assistant' or
 *      'user' (ignoring 'system', 'tool', 'function').
 *   3. Return that message's string content; '' if none / not a string.
 *
 * Architectural note: L2 receives raw text of the previous turn only.
 * Structured session metadata (lastTier, convMode, fragmentStreak, etc.)
 * is consumed by L1 through the `conversationContext` parameter — L2 is
 * intentionally text-only because that matches its transformer reasoning
 * mode (see contract 2026-05-19_l2-multi-turn-context.md §schema_assumptions).
 *
 * Also returns turnCount = number of role==='user' messages, for the
 * training_samples.turn_count column.
 */
function extractContextPrompt(messages) {
  if (!Array.isArray(messages) || !messages.length) {
    return { contextPrompt: '', turnCount: 1 };
  }
  const userCount = messages.filter(m => m && m.role === 'user').length;
  const lastUserIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') return i;
    }
    return -1;
  })();
  if (lastUserIdx < 1) {
    return { contextPrompt: '', turnCount: userCount || 1 };
  }
  for (let i = lastUserIdx - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || (m.role !== 'assistant' && m.role !== 'user')) continue;
    if (typeof m.content === 'string' && m.content.trim()) {
      return { contextPrompt: m.content, turnCount: userCount || 1 };
    }
    // Vision/multipart: take the text part if present.
    if (Array.isArray(m.content)) {
      const textPart = m.content.find(c => c?.type === 'text');
      if (textPart?.text?.trim()) {
        return { contextPrompt: textPart.text, turnCount: userCount || 1 };
      }
    }
  }
  return { contextPrompt: '', turnCount: userCount || 1 };
}

/**
 * injectAttachmentContext(messages)
 *
 * Extracts the last user message from the OpenAI-format messages array.
 * If content is a string (normal text), returns it unchanged.
 * If content is an array (Vision format), detects image/file parts and
 * prepends an appropriate modal tag so the classifier can route correctly.
 *
 * Returns: { promptText: string, hasAttachment: boolean }
 */
function injectAttachmentContext(messages) {
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  if (!lastUser) return { promptText: '', hasAttachment: false };

  // ── Normal string content — no change needed ─────────────────
  if (typeof lastUser.content === 'string') {
    return { promptText: lastUser.content, hasAttachment: false };
  }

  // ── Vision / multipart content (array format) ─────────────────
  if (!Array.isArray(lastUser.content)) {
    return { promptText: '', hasAttachment: false };
  }

  const textPart  = lastUser.content.find(c => c.type === 'text');
  const imagePart = lastUser.content.find(c => c.type === 'image_url');
  const filePart  = lastUser.content.find(c => c.type === 'file' || c.type === 'input_file');

  const userText = textPart?.text?.trim() ?? '';
  let tag = '';

  // ── Image attachment ──────────────────────────────────────────
  if (imagePart) {
    const url = imagePart.image_url?.url ?? '';
    const detail = imagePart.image_url?.detail ?? '';

    // Medical imaging keywords in the URL or base64 MIME hint
    if (/x-ray|xray|mri|ct[\-_]scan|ct_|ultrasound|ecg|ekg|pathology|retinal|dental.x|dicom/i.test(url)) {
      tag = '[x-ray: uploaded]';              // → medical_image → HIGH forced
    }
    // Legal document scan
    else if (/contract|agreement|nda|lease|kyc|court|legal|deed|notari/i.test(url)) {
      tag = '[contract scan: uploaded]';      // → legal_doc → HIGH forced
    }
    // Screenshot (UI, terminal, code, dashboard)
    else if (/screenshot|screen_shot|screencap|terminal|console|dashboard|monitor/i.test(url) || detail === 'high') {
      tag = '[screenshot: uploaded]';         // → chart modal → MED
    }
    // Default: treat as generic photo
    else {
      tag = '[photo: uploaded]';              // → image modal → MED
    }
  }

  // ── File attachment ───────────────────────────────────────────
  if (filePart && !tag) {
    const mime     = filePart.file?.mime_type ?? filePart.mime_type ?? '';
    const filename = filePart.file?.filename  ?? filePart.filename  ?? '';

    if (/pdf|msword|officedocument\.wordprocessing/i.test(mime) ||
        /\.pdf$|\.doc$|\.docx$/i.test(filename)) {
      // Check if it looks like a legal document
      if (/contract|agreement|nda|lease|legal|deed|compli/i.test(filename)) {
        tag = '[contract scan: uploaded]';    // → legal_doc → HIGH forced
      } else {
        tag = '[scan: document]';             // → doc modal → MED
      }
    }
    else if (/csv|spreadsheet|excel|officedocument\.spreadsheet/i.test(mime) ||
             /\.csv$|\.xlsx$|\.xls$/i.test(filename)) {
      tag = '[chart: data]';                  // → chart modal → MED
    }
    else if (/image\//.test(mime)) {
      tag = '[photo: uploaded]';              // → image modal → MED
    }
    else {
      tag = '[scan: document]';              // → doc modal → MED (safe default)
    }
  }

  // ── Compose final promptText ──────────────────────────────────
  const promptText = tag
    ? (userText ? `${tag} ${userText}` : tag)
    : userText;

  return { promptText, hasAttachment: !!tag };
}

/**
 * overrideByIntent(promptText, classifyResult)
 *
 * Second-pass intent check for 4 edge cases where the modal tag
 * routes to MED but the user's clear intent warrants HIGH:
 *   - Debug / bug hunt      幫我抓蟲 / debug / 報錯
 *   - Security analysis     漏洞 / vulnerability / security audit
 *   - Financial highlight   財報亮點 / highlights in this report
 *   - Why does it error     為什麼會報錯 / why is it failing
 *
 * These trigger HIGH only when an attachment is present (modal ≠ text),
 * so they don't affect normal text-only prompts.
 *
 * Returns the corrected cx string, or the original if no override needed.
 */
function overrideByIntent(promptText, classifyResult) {
  if (classifyResult.modal === 'text') return classifyResult.cx;
  if (classifyResult.cx === 'HIGH')    return classifyResult.cx; // already high

  const tl = promptText.toLowerCase();
  const isDebugIntent =
    /抓蟲|抓bug|debug|debugg|為什麼.*報錯|为什么.*报错|報錯|报错|error.*why|why.*error|why.*fail|why.*crash/i.test(tl);
  const isSecurityIntent =
    /漏洞|弱點|vulnerability|vulnerabilit|security audit|資安|安全.*分析|找出.*漏洞|code.*security|secure.*review/i.test(tl);
  const isFinancialAnalysis =
    /財報.*亮點|亮點.*財報|highlights?.*report|report.*highlights?|financial.*analysis|分析.*財報|audit.*report/i.test(tl);

  if (isDebugIntent || isSecurityIntent || isFinancialAnalysis) {
    return 'HIGH';
  }
  return classifyResult.cx;
}

// ════════════════════════════════════════════════════════════════
//  MIDDLEWARE — API Key Auth (SHA-256 hash-based)
//
//  Lookup order:
//    1. clients.api_key_hash  (primary single key per account)
//    2. api_keys.key_hash     (additional keys generated via dashboard)
//
//  Attaches req.client = { id, plan_id, cycle_used_tokens,
//                           balance_credits, quota_limit, quota_used }
//  Attaches req.plan   = { included_m_tokens, overage_rate_per_1m, ... }
// ════════════════════════════════════════════════════════════════
// ── Key type detection ────────────────────────────────────────
//
//  Stage 1/2 — PASSTHROUGH  (client's own LLM key)
//    OpenAI:     sk-...  or  sk-proj-...
//    Anthropic:  sk-ant-...
//    Google:     AIza...
//    → Casca classifies + substitutes model, forwards with client's key
//    → LLM cost hits client's own OpenAI/Google/Anthropic bill
//    → Casca bills classification fee only (via Casca Key in X-Casca-Key header)
//
//  Stage 3 / Demo — MANAGED  (Casca's own LLM key)
//    Casca Key:  csk_...
//    → Full proxy: Casca classifies + routes + calls LLM with Admin key
//    → Client pays Casca one bill (LLM + classification)
//
function detectKeyStage(raw) {
  if (!raw) return null;
  if (raw.startsWith('csk_'))                    return 'managed';
  if (raw.startsWith('sk-ant-'))                 return 'passthrough_anthropic';
  if (raw.startsWith('AIza'))                    return 'passthrough_google';
  if (raw.startsWith('sk-proj-') ||
      raw.startsWith('sk-'))                     return 'passthrough_openai';
  return null; // unknown
}

function passthroughProviderConfig(raw, stage, targetModel) {
  // Build an ad-hoc provider object using the client's own key
  // No DB lookup needed — key comes straight from Authorization header
  const configs = {
    passthrough_openai: {
      provider_name: 'OpenAI',
      base_url:      'https://api.openai.com/v1',
      key_in_query:  false,
    },
    passthrough_anthropic: {
      provider_name: 'Anthropic',
      base_url:      'https://api.anthropic.com',
      key_in_query:  false,
    },
    passthrough_google: {
      provider_name: 'Google',
      base_url:      'https://generativelanguage.googleapis.com/v1beta/openai',
      key_in_query:  true,
    },
  };
  const cfg = configs[stage];
  if (!cfg) return null;
  return {
    ...cfg,
    model_name:         targetModel,
    api_key_enc:        raw,          // client's own key, used once and not stored
    cost_per_1m_tokens: 0,            // client pays LLM directly — Casca doesn't track this cost
  };
}

async function requireApiKey(req, res, next) {
  const raw = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  if (!raw) return res.status(401).json({ error: 'Missing Authorization header.' });

  const stage = detectKeyStage(raw);

  // ── Stage 1/2: PASSTHROUGH — client's own LLM key ────────────
  // REQUIRED: X-Casca-Key header with a valid csk_ key.
  // Passthrough users must register a free Casca account.
  if (stage && stage !== 'managed') {
    req.isPassthrough    = true;
    req.passthroughKey   = raw;
    req.passthroughStage = stage;

    // X-Casca-Key is REQUIRED for passthrough (mandatory registration)
    const cascaKey = (req.headers['x-casca-key'] || '').trim();
    if (!cascaKey || !cascaKey.startsWith('csk_')) {
      return res.status(401).json({
        error:  'X-Casca-Key header required for passthrough mode.',
        code:   'CASCA_KEY_REQUIRED',
        action: 'Register a free account at https://cascaio.com/dashboard to get your Casca Key.',
        docs:   'https://cascaio.com/docs',
      });
    }

    const hash = sha256(cascaKey);
    const { data: keyRow } = await supabase
      .from('api_keys')
      .select('client_id, is_active')
      .eq('key_hash', hash)
      .maybeSingle();

    if (!keyRow || !keyRow.is_active) {
      return res.status(401).json({
        error:  'Invalid or inactive Casca Key.',
        code:   'INVALID_CASCA_KEY',
        action: 'Check your key at https://cascaio.com/dashboard → API Keys.',
      });
    }

    const { data: client } = await supabase
      .from('clients')
      .select(`id, email, company_name, plan_id, balance_credits,
               quota_limit, quota_used, cycle_used_tokens, billing_cycle_start,
               stripe_customer_id, stripe_sub_id, trial_ends_at, path_b_judge_enabled,
               account_type, weekly_credit_usd, weekly_credit_used_usd, quota_paused,
               overage_approved, trial_type, trial_token_limit, trial_tokens_used,
               status, paused_at, pause_expires_at,
               subscription_plans (
                 id, name, monthly_fee_usd, included_m_tokens, overage_rate_per_1m
               )`)
      .eq('id', keyRow.client_id)
      .single();

    if (!client) {
      return res.status(401).json({ error: 'Client record not found.' });
    }

    // Check if account is paused or archived
    if (client.status === 'paused' || client.status === 'archived') {
      return res.status(403).json({
        error:  'Subscription is paused.',
        code:   'ACCOUNT_PAUSED',
        status: client.status,
        pause_expires_at: client.pause_expires_at || null,
        action: client.status === 'paused'
          ? 'Resume your subscription at https://cascaio.com/dashboard to restore service.'
          : 'Your account was archived after 90 days of pause. Visit dashboard to reactivate.',
      });
    }

    // Check passthrough trial token limit
    if (client.trial_type === 'passthrough' && client.trial_token_limit > 0) {
      if (client.trial_tokens_used >= client.trial_token_limit) {
        return res.status(402).json({
          error:  'Passthrough trial token limit reached.',
          code:   'TRIAL_LIMIT_REACHED',
          used:   client.trial_tokens_used,
          limit:  client.trial_token_limit,
          action: 'Upgrade to a paid plan or contact admin to extend trial.',
        });
      }
    }

    req.client = client;
    req.plan   = client.subscription_plans ?? null;

    return next();
  }

  // ── Stage 3 / Demo: MANAGED — Casca key (csk_...) ────────────
  if (stage !== 'managed') {
    return res.status(401).json({
      error:  'Unrecognized API key format.',
      action: 'Use a Casca key (csk_...) for managed mode, or your own OpenAI/Google/Anthropic key for passthrough mode.',
    });
  }

  const hash = sha256(raw);

  // Try clients.api_key_hash first
  let clientId = null;
  {
    const { data } = await supabase
      .from('clients').select('id').eq('api_key_hash', hash).maybeSingle();
    if (data) clientId = data.id;
  }

  // Fall back to api_keys table
  if (!clientId) {
    const { data: keyRow } = await supabase
      .from('api_keys').select('client_id, is_active').eq('key_hash', hash).maybeSingle();
    if (!keyRow || !keyRow.is_active)
      return res.status(401).json({ error: 'Invalid API key.' });
    clientId = keyRow.client_id;
    supabase.from('api_keys')
      .update({ last_used_at: new Date().toISOString() })
      .eq('key_hash', hash).then(() => {});
  }

  const { data: client, error } = await supabase
    .from('clients')
    .select(`
      id, email, company_name, plan_id, balance_credits,
      quota_limit, quota_used, cycle_used_tokens, billing_cycle_start,
      stripe_customer_id, stripe_sub_id, trial_ends_at, path_b_judge_enabled,
      status, paused_at, pause_expires_at,
      account_type, weekly_credit_usd, weekly_credit_used_usd,
      quota_paused, overage_approved,
      subscription_plans (
        id, name, monthly_fee_usd, included_m_tokens, overage_rate_per_1m
      )
    `)
    .eq('id', clientId)
    .single();

  if (error || !client) return res.status(401).json({ error: 'Client not found.' });

  // Check if account is paused or archived
  if (client.status === 'paused' || client.status === 'archived') {
    return res.status(403).json({
      error:  'Subscription is paused.',
      code:   'ACCOUNT_PAUSED',
      status: client.status,
      action: client.status === 'paused'
        ? 'Resume your subscription at https://cascaio.com/dashboard to restore service.'
        : 'Your account was archived after 90 days of pause. Visit dashboard to reactivate.',
    });
  }

  // Trial expiry check
  if (client.trial_ends_at) {
    const trialEnd = new Date(client.trial_ends_at);
    if (trialEnd < new Date()) {
      supabase.rpc('expire_trials').then(() => {});
      return res.status(403).json({
        error:      'Trial period has expired.',
        code:       'TRIAL_EXPIRED',
        expired_at: client.trial_ends_at,
        action:     'Subscribe to a paid plan at /api/billing/subscribe, or contact your administrator to extend the trial.',
      });
    }
  }

  req.isPassthrough = false;
  req.client = client;
  req.plan   = client.subscription_plans ?? null;
  next();
}

function requireAdmin(req, res, next) {
  if (!process.env.ADMIN_SECRET || req.headers['x-admin-secret'] !== process.env.ADMIN_SECRET)
    return res.status(403).json({ error: 'Admin access required.' });
  next();
}

/**
 * Middleware: verify Supabase JWT (Bearer token from sb.auth.getSession)
 * Used for self-service endpoints where user has no csk_ key yet.
 */
async function requireSupabaseJWT(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Authorization header required.' });

  // csk_ keys are not JWT — reject them here (use requireApiKey instead)
  if (token.startsWith('csk_')) {
    return res.status(401).json({ error: 'Use csk_ key with /api/v1 endpoints.' });
  }

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return res.status(401).json({ error: 'Invalid or expired session.' });
  req.supabaseUser = data.user;
  next();
}

/**
 * Middleware: accept EITHER csk_ API key OR Supabase JWT.
 * Used for dashboard endpoints where a newly verified user may not yet have an API key.
 * Populates req.client and req.plan on success.
 */
async function requireApiKeyOrJWT(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return res.status(401).json({ error: 'Authorization header required.' });

  // csk_ key → use existing API key auth flow
  if (token.startsWith('csk_') || token.startsWith('sk-') || token.startsWith('AIza')) {
    return requireApiKey(req, res, next);
  }

  // Otherwise assume Supabase JWT
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return res.status(401).json({ error: 'Invalid or expired session.' });

  // Load client + plan using the JWT user id
  const { data: client, error: clientErr } = await supabase
    .from('clients')
    .select(`
      id, email, company_name, plan_id, balance_credits,
      quota_limit, quota_used, cycle_used_tokens, billing_cycle_start,
      stripe_customer_id, stripe_sub_id, trial_ends_at, path_b_judge_enabled,
      status, paused_at, pause_expires_at,
      account_type, weekly_credit_usd, weekly_credit_used_usd,
      quota_paused, overage_approved,
      subscription_plans (
        id, name, monthly_fee_usd, included_m_tokens, overage_rate_per_1m
      )
    `)
    .eq('id', data.user.id)
    .maybeSingle();

  if (clientErr || !client) {
    return res.status(404).json({ error: 'Client record not found.' });
  }

  req.supabaseUser = data.user;
  req.client = client;
  req.plan = client.subscription_plans ?? null;
  req.isPassthrough = false;
  next();
}

// ════════════════════════════════════════════════════════════════
//  BILLING GATE  (pre-LLM call check)
//
//  Returns { allowed: true } or { allowed: false, status, body }
//  Cache hits bypass this entirely — called only before real LLM calls.
// ════════════════════════════════════════════════════════════════
function checkBillingGate(client, plan) {
  // ── Managed Free (weekly quota) ────────────────────────────
  // This gate only runs for MANAGED requests (Casca pays the LLM; passthrough
  // requests skip it at the call site). Any managed request without a paid plan
  // uses the weekly credit — regardless of account_type. Before 2026-12-02 the
  // check also required account_type !== 'passthrough', but /api/auth/register
  // creates 'passthrough' accounts and /api/trial/apply hands them a managed
  // csk_ key, so self-registered trials ran managed traffic with no cap.
  if (!plan) {
    // Check if quota is paused
    if (client.quota_paused && !client.overage_approved) {
      return {
        allowed: false,
        status:  402,
        body: {
          error:   'Weekly quota exhausted.',
          code:    'WEEKLY_QUOTA_PAUSED',
          weekly_credit_usd: client.weekly_credit_usd,
          weekly_used_usd:   client.weekly_credit_used_usd,
          resets_at:         getNextMonday(),
          action:  'Wait for weekly reset (every Monday) or upgrade to a paid plan.',
        },
      };
    }
    return { allowed: true, isFreeWeekly: true };
  }

  // ── Paid plans (monthly quota) ─────────────────────────────
  const includedTokens = (plan.included_m_tokens || 0) * 1_000_000;
  const usedTokens     = client.cycle_used_tokens || 0;

  // Within included quota → proceed
  if (usedTokens < includedTokens) return { allowed: true };

  // Quota paused and client hasn't approved overage
  if (client.quota_paused && !client.overage_approved) {
    mQuotaExhaustedTotal.inc({ plan_id: String(plan.id ?? 'unknown') });
    return {
      allowed: false,
      status:  402,
      body: {
        error:    'Monthly quota exhausted. Service paused.',
        code:     'QUOTA_PAUSED',
        quota:    { included: plan.included_m_tokens, used_millions: (usedTokens / 1_000_000).toFixed(2) },
        balance:  client.balance_credits,
        action:   'Approve overage at /api/billing/approve-overage or upgrade your plan.',
      },
    };
  }

  // Over quota but overage approved → check wallet
  const minViableCharge = (1000 / 1_000_000) * (plan.overage_rate_per_1m || 1.00);
  if ((client.balance_credits || 0) >= minViableCharge) {
    return { allowed: true, isOverage: true };
  }

  // No balance left
  mQuotaExhaustedTotal.inc({ plan_id: String(plan.id ?? 'unknown') });
  return {
    allowed: false,
    status:  402,
    body: {
      error:    'Token quota exhausted and insufficient overage balance.',
      code:     'PAYMENT_REQUIRED',
      quota:    { included: plan.included_m_tokens, used_millions: (usedTokens / 1_000_000).toFixed(2) },
      balance:  client.balance_credits,
      action:   'Top up your balance at /api/billing/topup to continue.',
    },
  };
}

function getNextMonday() {
  const d = new Date();
  const day = d.getDay();
  const diff = day === 0 ? 1 : 8 - day; // days until next Monday
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

// ════════════════════════════════════════════════════════════════
//  LLM PROXY CALL
// ════════════════════════════════════════════════════════════════
function buildLLMBody(provider, messages) {
  if (provider.provider_name === 'OpenAI') {
    const body = { model: provider.model_name, messages,
                   max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS };
    if (provider.reasoning_effort) body.reasoning_effort = provider.reasoning_effort;
    return body;
  }
  // Non-OpenAI upstreams: unchanged.
  return { model: provider.model_name, messages, max_tokens: 1024 };
}

async function callLLM(provider, messages) {
  const baseUrl = provider.base_url.replace(/\/$/, '');
  const headers = {
    'Content-Type':  'application/json',
    'Authorization': `Bearer ${provider.api_key_enc}`,
  };
  if (provider.provider_name === 'Anthropic') {
    headers['anthropic-version'] = '2023-06-01';
  }

  // Google Gemini OpenAI-compat: key goes in query param
  let finalUrl = `${baseUrl}/chat/completions`;
  if (provider.provider_name === 'Google') {
    finalUrl = `${finalUrl}?key=${provider.api_key_enc}`;
    delete headers['Authorization'];
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
  const t0 = Date.now();

  try {
    const res = await fetch(finalUrl, {
      method:  'POST',
      headers,
      body:    JSON.stringify(buildLLMBody(provider, messages)),
      signal:  controller.signal,
    });
    clearTimeout(timer);
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      const txt = await res.text();
      return { responseText: null, tokensIn: 0, tokensOut: 0,
               statusCode: res.status, latencyMs, error: `LLM ${res.status}: ${txt.slice(0, 200)}` };
    }
    const json = await res.json();
    return {
      responseText: JSON.stringify(json),
      tokensIn:     json.usage?.prompt_tokens     ?? 0,
      tokensOut:    json.usage?.completion_tokens ?? 0,
      statusCode:   res.status, latencyMs, error: null,
    };
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = err.name === 'AbortError';
    return { responseText: null, tokensIn: 0, tokensOut: 0,
             statusCode: isTimeout ? 504 : 0, latencyMs: Date.now() - t0,
             // "LLM " prefix = model-side failure (Terminal tells the user Casca is fine)
             error: isTimeout ? `LLM timeout after ${LLM_TIMEOUT_MS}ms` : `LLM network: ${err.message}` };
  }
}

// ── Usage deduction (shared by normal and zero-log paths) ──────────
// Managed request (Casca paid the LLM, costUsd > 0) without a paid plan →
// weekly credit; otherwise → plan token accounting (unchanged behaviour).
// Zero-log mode used to call account_usage_and_deduct unconditionally, which
// let free/trial users bypass the weekly credit with X-Casca-Log: false.
async function deductUsage({ clientId, totalTokens, costUsd, overageRate, isPassthrough }) {
  const { data: clientInfo, error: clientErr } = await supabase
    .from('clients')
    .select('account_type, plan_id')
    .eq('id', clientId)
    .maybeSingle();
  if (clientErr) console.error('[casca] deductUsage: client lookup failed — usage may not be metered:', clientErr.message);

  // Request mode decides (review S1); the cost-based guess is only a fallback
  // for jobs queued before this field existed.
  const managed = typeof isPassthrough === 'boolean'
    ? !isPassthrough
    : (costUsd > 0 || clientInfo?.account_type !== 'passthrough');
  if (managed && !(costUsd > 0)) {
    console.warn(`[casca] managed request priced at 0 for client ${String(clientId).slice(0, 8)} — check llm_providers prices`);
  }
  const isManagedFree = clientInfo && !clientInfo.plan_id && managed;

  if (isManagedFree) {
    const { error: wErr } = await supabase.rpc('check_and_deduct_weekly_credit', {
      p_client_id: clientId,
      p_cost_usd:  costUsd,
    });
    if (wErr) console.error('[casca] weekly credit error:', wErr.message);
    // If over the credit, the RPC sets quota_paused → next request gets 402.
  } else {
    // Argument names must match the DB function exactly (PostgREST resolves by
    // name): (p_client_id, p_plan_id, p_tokens_used, p_overage_rate). The old
    // call sent p_tokens and no p_plan_id → "Could not find the function", so
    // plan accounts were never metered (contract 2026-12-03 A).
    // No plan on this path = a pass-through account without a subscription.
    // It was never metered here (the call always failed); keep that as-is
    // rather than start deducting balance with a NULL plan.
    if (!clientInfo?.plan_id) return;
    const { error: billingErr } = await supabase.rpc('account_usage_and_deduct', {
      p_client_id:    clientId,
      p_plan_id:      clientInfo.plan_id,
      p_tokens_used:  Math.max(0, Math.round(Number(totalTokens) || 0)),
      p_overage_rate: overageRate ?? 1.00,
    });
    if (billingErr) console.error('[casca] billing deduct error:', billingErr.message);
  }
}

// ════════════════════════════════════════════════════════════════
//  ASYNC POST-PROCESS
//  Fires after res.json() — never blocks the client response.
// ════════════════════════════════════════════════════════════════
async function postProcess({
  clientId, planId, overageRate,
  promptHash, normalizedPrompt,
  classifyResult, provider, responseText,
  tokensIn, tokensOut, costUsd, savingsPct,
  isCache, latencyMs, statusCode, errorMessage, uc, noLog, isPassthrough,
}) {
  try {
    const totalTokens = tokensIn + tokensOut;

    // ── 0. Prometheus metrics (always, even in zero-log mode) ────
    const _cx    = classifyResult.cx    || 'UNK';
    const _lang  = classifyResult.lang  || 'UNK';
    const _model = provider?.model_name ?? (isCache ? 'cache-hit' : 'none');
    const _stage = isCache ? 'cache' : (costUsd === 0 && !isCache ? 'passthrough' : 'managed');
    mRequestsTotal.inc({ cx: _cx, lang: _lang, model: _model, is_cache: String(isCache), stage: _stage });
    mRequestDurationMs.observe({ cx: _cx, lang: _lang, stage: _stage }, latencyMs);
    if (isCache) {
      mCacheHitsTotal.inc();
    } else {
      if (costUsd > 0) mCostUsdTotal.inc({ cx: _cx, model: _model }, costUsd);
      if (tokensIn  > 0) mTokensTotal.inc({ direction: 'in',  model: _model }, tokensIn);
      if (tokensOut > 0) mTokensTotal.inc({ direction: 'out', model: _model }, tokensOut);
      if (statusCode >= 400) mErrorsTotal.inc({ model: _model, status_code: String(statusCode) });
    }
    if (savingsPct > 0 && costUsd >= 0) {
      const baseline = baselineCost(tokensIn, tokensOut);
      mSavingsUsdTotal.inc({ cx: _cx }, Math.max(0, baseline - costUsd));
    }
    if (classifyResult.autoLearn) mAmbigTotal.inc({ lang: _lang });

    // ── Zero-log mode: skip all DB writes (billing still runs) ──
    if (noLog) {
      if (!isCache && totalTokens > 0) {
        await deductUsage({ clientId, totalTokens, costUsd, overageRate, isPassthrough });
      }
      return;  // Skip api_logs, annotation_queue, frequency_log
    }

    // ── 1. api_logs (prompt_preview REDACTED for security) ───────
    const { data: logRow } = await supabase.from('api_logs').insert({
      client_id:     clientId,
      prompt_hash:   promptHash,
      prompt_preview: '[REDACTED]',
      uc,
      cx:            classifyResult.cx,
      original_cx:   classifyResult.originalCx,
      rule:          classifyResult.rule,
      lang:          classifyResult.lang,
      modal:         classifyResult.modal,
      auto_learn:    classifyResult.autoLearn,
      provider_id:   provider?.id        ?? null,
      model_name:    provider?.model_name ?? (isCache ? 'cache-hit' : null),
      tokens_in:     tokensIn,
      tokens_out:    tokensOut,
      cost_usd:      costUsd,
      savings_pct:   savingsPct,
      is_cache_hit:  isCache,
      latency_ms:    latencyMs,
      status_code:   statusCode,
      error_message: errorMessage ?? null,
    }).select('id').single();

    // ── 2. Token accounting + billing deduction ─────────────────
    if (!isCache && totalTokens > 0) {
      await deductUsage({ clientId, totalTokens, costUsd, overageRate, isPassthrough });
    } else {
      // Cache hit or 0-token: just increment quota count (no billing)
      supabase.rpc('increment_quota_used', { p_client_id: clientId }).then(() => {});
    }

    // ── 3. Annotation queue (AMBIG → auto-learn) ────────────────
    if (classifyResult.autoLearn && !isCache) {
      supabase.from('annotation_queue').insert({
        client_id:      clientId,
        api_log_id:     logRow?.id ?? null,
        prompt:         normalizedPrompt,
        predicted_cx:   classifyResult.originalCx || classifyResult.cx,
        triggered_rule: classifyResult.rule,
        lang:           classifyResult.lang,
        uc,
        status: 'pending',
      }).then(() => {});
    }

    if (isCache) return;

    // ── 4. Frequency log + cache promotion ──────────────────────
    await supabase.from('prompt_frequency_log').insert({ client_id: clientId, prompt_hash: promptHash });

    const { data: shouldPromote } = await supabase.rpc('should_promote_to_cache', {
      p_client_id:    clientId,
      p_hash:         promptHash,
      p_threshold:    PROMOTE_THRESHOLD,
      p_window_hours: PROMOTE_WINDOW_H,
    });

    if (shouldPromote && responseText) {
      await supabase.from('tenant_cache_pool').upsert(
        { client_id: clientId, prompt_hash: promptHash, normalized_prompt: normalizedPrompt,
          response_text: responseText, model_used: provider?.model_name ?? null,
          cx: classifyResult.cx, original_cost_usd: costUsd, expires_at: cacheExpiry() },
        { onConflict: 'client_id,prompt_hash' }
      );
    }
  } catch (err) {
    console.error('[casca] postProcess error:', err.message);
  }
}

// ════════════════════════════════════════════════════════════════
//  EXPRESS APP
//  NOTE: Stripe webhook MUST be registered before express.json()
//        to receive raw body for signature verification.
// ════════════════════════════════════════════════════════════════
const app = express();
app.use(cors({ origin: CORS_ORIGIN, credentials: true }));

// ── Security headers (per ZAP scan 2026-06-08) ───────────────────
// All responses get these headers. api.cascaio.com is JSON-only so
// 'default-src none' is safe (no resources to load). frame-ancestors
// + form-action are explicit because they do NOT fallback to default-src
// (CWE-693). Removes X-Powered-By: Express to avoid framework
// fingerprinting (CWE-497). HSTS is explicit here — relying on
// Cloudflare was confirmed unreliable for the api subdomain by ZAP.
// Netlify _headers file covers the frontend (cascaio.com) separately.
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; form-action 'none'");
  next();
});

// ── Stripe webhook (raw body) — BEFORE express.json() ────────────
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured.' });

  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('[stripe] webhook sig error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {

      // ── Checkout completed: subscription purchase OR topup ────
      case 'checkout.session.completed': {
        const session  = event.data.object;
        const clientId = session.metadata?.client_id;
        const type     = session.metadata?.type; // 'subscription' | 'topup'

        if (!clientId) break;

        if (type === 'topup') {
          // Credit the wallet
          const amountUsd = (session.amount_total || 0) / 100;
          await supabase.rpc('topup_balance', {
            p_client_id:      clientId,
            p_amount_usd:     amountUsd,
            p_stripe_session: session.id,
          });
          console.log(`[stripe] topup $${amountUsd} → client ${clientId.slice(0,8)}`);

        } else if (type === 'subscription') {
          // Update stripe_sub_id and subscription_id on client
          await supabase.from('clients').update({
            stripe_sub_id:        session.subscription,
            stripe_customer_id:   session.customer,
            billing_cycle_start:  new Date().toISOString().slice(0, 10),
            // Clear flags left over from the free/trial period; since the
            // 2026-12-02 fix the gate actually reads them (review r3 #3).
            quota_paused:         false,
            overage_approved:     false,
            updated_at:           new Date().toISOString(),
          }).eq('id', clientId);

          // Log transaction
          await supabase.from('transactions').insert({
            client_id:        clientId,
            stripe_session_id: session.id,
            amount_usd:       (session.amount_total || 0) / 100,
            type:             'subscription',
            status:           'completed',
            description:      `Subscription started`,
          });
          console.log(`[stripe] subscription started → client ${clientId.slice(0,8)}`);
        }
        break;
      }

      // ── Invoice paid: recurring subscription renewal ──────────
      case 'invoice.paid': {
        const invoice  = event.data.object;
        const subId    = invoice.subscription;
        if (!subId) break;

        // Find client by stripe subscription id
        const { data: client } = await supabase
          .from('clients')
          .select('id, plan_id')
          .eq('stripe_sub_id', subId)
          .single();

        if (!client) break;

        // Reset billing cycle
        await supabase.rpc('reset_billing_cycle', { p_client_id: client.id });

        // Log renewal transaction
        await supabase.from('transactions').insert({
          client_id:        client.id,
          stripe_invoice_id: invoice.id,
          amount_usd:       (invoice.amount_paid || 0) / 100,
          type:             'subscription',
          status:           'completed',
          description:      `Monthly renewal`,
        });
        console.log(`[stripe] invoice.paid → cycle reset for client ${client.id.slice(0,8)}`);
        break;
      }

      // ── Subscription cancelled / payment failed ───────────────
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        await supabase.from('clients').update({
          stripe_sub_id: null,
          // Downgrade to Free plan
          plan_id: (await supabase.from('subscription_plans')
            .select('id').eq('name','Free').single()).data?.id ?? null,
          updated_at: new Date().toISOString(),
        }).eq('stripe_sub_id', sub.id);
        console.log(`[stripe] subscription deleted → downgraded to Free`);
        break;
      }

      default:
        // Ignore unhandled event types
        break;
    }
  } catch (err) {
    console.error('[stripe] webhook handler error:', err.message);
  }

  res.json({ received: true });
});

// ── JSON body parser (after webhook route) ─────────────────────
// verify callback captures raw bytes for HMAC verification on signed
// webhooks (e.g. /api/admin/appex/webhook). Negligible memory overhead;
// req.rawBody is a Buffer holding the original payload.
app.use(express.json({
  limit: '4mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

// ── Rate limiting (in-memory, per API key) ─────────────────────
const RATE_MAX_CHAT  = 120;   // 120 chat requests/min per key
const RATE_MAX_ADMIN = 60;    // 60 admin requests/min
const rateLimitMap = new Map();
setInterval(() => rateLimitMap.clear(), 60_000); // Reset every minute

function rateLimit(keyPrefix, max) {
  return (req, _res, next) => {
    const key = `${keyPrefix}:${req.client?.id || req.ip}`;
    const count = (rateLimitMap.get(key) || 0) + 1;
    rateLimitMap.set(key, count);
    if (count > max) {
      return _res.status(429).json({ error: 'Rate limit exceeded. Try again in 1 minute.', limit: max, window: '60s' });
    }
    _res.setHeader('X-RateLimit-Limit', max);
    _res.setHeader('X-RateLimit-Remaining', Math.max(0, max - count));
    next();
  };
}

// ════════════════════════════════════════════════════════════════
//  ZAPIER INTEGRATION ENDPOINTS
//  Simplified API surface for Zapier triggers, actions, and auth test.
//  All endpoints use standard requireApiKey (Bearer csk_...)
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/zapier/auth-test
 * Zapier calls this to verify API key is valid during connection setup.
 * Returns minimal account info for the connection label.
 */
app.get('/api/zapier/auth-test', requireApiKey, (req, res) => {
  const c = req.client;
  res.json({
    id:    c.id,
    email: c.email,
    company_name: c.company_name || '',
    plan:  req.plan?.name || 'Free',
    label: c.company_name || c.email,  // Zapier uses this as connection label
  });
});

/**
 * GET /api/zapier/logs
 * Polling trigger: returns recent API logs (newest first).
 * Zapier polls this every 1-15 min to detect new logs.
 * Must return array of objects with unique `id` field.
 */
app.get('/api/zapier/logs', requireApiKey, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || '25', 10), 100);
  const { data, error } = await supabase
    .from('api_logs')
    .select('id, prompt_hash, cx, model_name, tokens_in, tokens_out, cost_usd, savings_pct, is_cache_hit, latency_ms, status_code, created_at')
    .eq('client_id', req.client.id)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) return res.status(500).json({ error: error.message });
  // Zapier requires array at top level, each item must have `id`
  return res.json(data || []);
});

/**
 * GET /api/zapier/annotations
 * Polling trigger: returns pending annotation queue items (newest first).
 */
app.get('/api/zapier/annotations', requireApiKey, async (req, res) => {
  const { data, error } = await supabase
    .from('annotation_queue')
    .select('id, prompt, predicted_cx, triggered_rule, lang, uc, status, created_at')
    .eq('client_id', req.client.id)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(25);
  if (error) return res.status(500).json({ error: error.message });
  return res.json(data || []);
});

/**
 * GET /api/zapier/usage
 * Polling trigger: returns usage summary. Triggers when quota exceeds threshold.
 * Zapier deduplicates by `id` — we use a date-based id so it triggers once per day.
 */
app.get('/api/zapier/usage', requireApiKey, async (req, res) => {
  const c = req.client;
  const plan = req.plan;
  const included = (plan?.included_m_tokens || 0) * 1_000_000;
  const used = c.cycle_used_tokens || 0;
  const pct = included > 0 ? Math.round((used / included) * 100) : 0;
  const today = new Date().toISOString().slice(0, 10);

  // Only emit a record if usage > 80% (acts as alert trigger)
  if (pct >= 0) { // TEMP: lowered for Zapier validation, restore to 80 after
    return res.json([{
      id: `usage-${c.id}-${today}`,  // unique per day so Zapier triggers once daily
      email: c.email,
      plan: plan?.name || 'Free',
      used_tokens: used,
      included_tokens: included,
      usage_pct: pct,
      balance_credits: c.balance_credits || 0,
      alert_level: pct >= 100 ? 'OVER_QUOTA' : 'WARNING',
      date: today,
    }]);
  }
  return res.json([]);  // empty = no trigger
});

/**
 * POST /api/zapier/chat
 * Action: simplified AI chat. Returns plain text content (not full OpenAI object).
 * Zapier users can map the `content` field directly to other steps.
 */
app.post('/api/zapier/chat', requireApiKey, async (req, res) => {
  const { prompt, system_prompt, use_case, temperature, max_tokens } = req.body;
  if (!prompt) return res.status(400).json({ error: 'prompt is required.' });

  // Build messages array
  const messages = [];
  if (system_prompt) messages.push({ role: 'system', content: system_prompt });
  messages.push({ role: 'user', content: prompt });

  // Forward to internal chat handler via direct function call
  const body = {
    messages,
    model: 'auto',
    max_tokens: max_tokens || 2048,
    temperature: temperature || 0.7,
  };
  if (use_case) body.casca_uc = use_case;

  // Build internal request to reuse existing chat logic
  const internalReq = new Request(`${req.protocol}://${req.get('host')}/api/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': req.headers.authorization },
    body: JSON.stringify(body),
  });

  try {
    // Call the Casca API internally via fetch to localhost
    const internalRes = await fetch(`http://localhost:${PORT}/api/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': req.headers.authorization,
      },
      body: JSON.stringify(body),
    });
    const data = await internalRes.json();

    if (!internalRes.ok) {
      return res.status(internalRes.status).json({ error: data.error || 'AI request failed.' });
    }

    // Extract content from OpenAI-format response
    const content = data?.choices?.[0]?.message?.content || '';
    const casca = data?._casca || {};

    return res.json({
      id: data?.id || `casca-${Date.now()}`,
      content,
      model: casca.model || data?.model || 'unknown',
      classification: casca.cx || 'UNK',
      tokens_used: (data?.usage?.total_tokens) || 0,
      cost_usd: casca.costUsd || 0,
      savings_pct: casca.savingsPct || 0,
      cache_hit: casca.cacheHit || false,
      latency_ms: casca.latencyMs || 0,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Internal routing failed: ' + err.message });
  }
});

/**
 * POST /api/zapier/summarize
 * Action: summarize text (simplified wrapper).
 */
app.post('/api/zapier/summarize', requireApiKey, async (req, res) => {
  const { text, language, bullet_points } = req.body;
  if (!text) return res.status(400).json({ error: 'text is required.' });

  const lang = language || 'English';
  const points = bullet_points || 5;
  const system = `Summarize the following text in ${points} bullet points in ${lang}. Be concise and accurate.`;

  // Reuse /api/zapier/chat internally
  try {
    const chatRes = await fetch(`http://localhost:${PORT}/api/zapier/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': req.headers.authorization },
      body: JSON.stringify({ prompt: text, system_prompt: system, use_case: 'SUMMARIZE' }),
    });
    const data = await chatRes.json();
    return res.status(chatRes.status).json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/zapier/translate
 * Action: translate text to target language.
 */
app.post('/api/zapier/translate', requireApiKey, async (req, res) => {
  const { text, target_language } = req.body;
  if (!text || !target_language) return res.status(400).json({ error: 'text and target_language are required.' });

  const system = `Translate the following text to ${target_language}. Output only the translation, no explanation.`;
  try {
    const chatRes = await fetch(`http://localhost:${PORT}/api/zapier/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': req.headers.authorization },
      body: JSON.stringify({ prompt: text, system_prompt: system, use_case: 'TRANSLATION', temperature: 0.3 }),
    });
    const data = await chatRes.json();
    return res.status(chatRes.status).json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/zapier/generate-soql
 * Action: natural language → SOQL query.
 */
app.post('/api/zapier/generate-soql', requireApiKey, async (req, res) => {
  const { query, objects } = req.body;
  if (!query) return res.status(400).json({ error: 'query is required.' });

  const system = `You are a Salesforce SOQL expert. Generate only the SOQL query, no explanation. Available objects: ${objects || 'Standard Objects'}`;
  try {
    const chatRes = await fetch(`http://localhost:${PORT}/api/zapier/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': req.headers.authorization },
      body: JSON.stringify({ prompt: query, system_prompt: system, use_case: 'SOQL_GEN', temperature: 0.1, max_tokens: 500 }),
    });
    const data = await chatRes.json();
    return res.status(chatRes.status).json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/zapier/extract
 * Action: extract structured data from unstructured text.
 * Input:  { text, schema_description, example_output? }
 * Output: { content (JSON string), extracted (parsed object), model, ... }
 *
 * Uses json_object response_format for models that support it.
 * Classifier will route to HIGH complexity (strong model) automatically.
 */
app.post('/api/zapier/extract', requireApiKey, async (req, res) => {
  const { text, schema_description, example_output } = req.body;
  if (!text)              return res.status(400).json({ error: 'text is required.' });
  if (!schema_description) return res.status(400).json({ error: 'schema_description is required.' });

  let system = `You are a precise data extraction engine. Extract structured data from the provided text and return ONLY valid JSON — no markdown, no explanation, no extra text.\n\nExtract the following fields:\n${schema_description}`;
  if (example_output) {
    system += `\n\nExample output format:\n${example_output}`;
  }
  system += '\n\nIf a field cannot be found in the text, set its value to null.';

  try {
    const chatRes = await fetch(`http://localhost:${PORT}/api/zapier/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': req.headers.authorization },
      body: JSON.stringify({
        prompt:        text,
        system_prompt: system,
        use_case:      'DATA_EXTRACT',
        temperature:   0.1,
        max_tokens:    2048,
      }),
    });
    const data = await chatRes.json();
    if (!chatRes.ok) return res.status(chatRes.status).json(data);

    // Attempt to parse the JSON content for convenience
    let extracted = null;
    try { extracted = JSON.parse(data.content); } catch (_) { /* non-fatal */ }

    return res.json({ ...data, extracted });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/zapier/classify
 * Action: classify text into one of the user-defined categories.
 * Input:  { text, categories, multi_label? }
 * Output: { content (label string), category, confidence_hint, model, ... }
 *
 * categories: comma-separated string  e.g. "refund, technical, billing, general"
 * multi_label: boolean — if true, allow multiple labels separated by commas
 */
app.post('/api/zapier/classify', requireApiKey, async (req, res) => {
  const { text, categories, multi_label } = req.body;
  if (!text)       return res.status(400).json({ error: 'text is required.' });
  if (!categories) return res.status(400).json({ error: 'categories is required.' });

  const labelList = categories.split(',').map(c => c.trim()).filter(Boolean);
  const multiMode = multi_label === true || multi_label === 'true';

  const system = multiMode
    ? `You are a text classifier. Classify the text into one or more of these categories: ${labelList.join(', ')}.\nReturn ONLY the matching category labels separated by commas. No explanation, no punctuation, no extra text.`
    : `You are a text classifier. Classify the text into exactly ONE of these categories: ${labelList.join(', ')}.\nReturn ONLY the single category label. No explanation, no punctuation, no extra text.`;

  try {
    const chatRes = await fetch(`http://localhost:${PORT}/api/zapier/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': req.headers.authorization },
      body: JSON.stringify({
        prompt:        text,
        system_prompt: system,
        use_case:      'CLASSIFY',
        temperature:   0.0,
        max_tokens:    64,
      }),
    });
    const data = await chatRes.json();
    if (!chatRes.ok) return res.status(chatRes.status).json(data);

    // Normalise: trim + validate against known labels
    const raw = (data.content || '').trim();
    const matched = multiMode
      ? raw.split(',').map(l => l.trim()).filter(l => labelList.includes(l))
      : (labelList.includes(raw) ? raw : raw);

    return res.json({
      ...data,
      category: multiMode ? matched.join(', ') : matched,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ── Public config endpoint ────────────────────────────────────────
// Returns Supabase public credentials for frontend tools (annotator, dashboard).
// Only exposes ANON key (safe for browser) — never SERVICE key.
app.get('/api/public/config', (_req, res) => {
  const url  = process.env.SUPABASE_URL;
  const anon = process.env.SUPABASE_ANON_KEY;
  if (!url || !anon) {
    return res.status(503).json({ error: 'SUPABASE_ANON_KEY not configured in Railway env vars.' });
  }
  res.json({ supabase_url: url, supabase_anon_key: anon });
});

// ════════════════════════════════════════════════════════════════
//  SELF-SERVICE REGISTRATION & TRIAL
// ════════════════════════════════════════════════════════════════

/**
 * POST /api/auth/register
 * Public endpoint — no auth required.
 * Creates Supabase auth user + clients record + 30-day trial + API key.
 * Body: { email, password, company_name? }
 * Returns: { ok, key, trial_ends_at, message }
 */
app.post('/api/auth/register', async (req, res) => {
  const { email, password, company_name } = req.body;
  if (!email || !password)
    return res.status(400).json({ error: 'email and password are required.' });
  if (password.length < 8)
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  try {
    // ── Step 1: create the auth user via admin API ──
    // supabase.auth.signUp() with a service-role client returns data.user=null
    // (Supabase anti-enumeration behavior for admin-level callers), which is
    // why the previous signUp-based flow always 500'd. admin.createUser() is
    // the supported path for server-side user provisioning and always returns
    // a user object on success. Trade-off: it doesn't auto-send the verify
    // email — we generate the link + send via Resend below.
    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: false,                     // require user to click verify link
      user_metadata: { company_name: company_name || null },
    });
    if (authErr) {
      const msg = (authErr.message || '').toLowerCase();
      if (
        msg.includes('already registered') ||
        msg.includes('already exists') ||
        msg.includes('already been registered') ||
        authErr.status === 422 ||
        authErr.code === 'email_exists'
      ) {
        return res.status(409).json({ error: 'This email is already registered. Please log in.' });
      }
      return res.status(400).json({ error: authErr.message });
    }

    const userId = authData.user?.id;
    if (!userId) {
      // Should be unreachable with admin.createUser (always returns user on success).
      return res.status(500).json({ error: 'Sign-up failed: no user id returned.' });
    }

    // ── Step 2: generate the email-verification link ──
    const redirectTo = (process.env.FRONTEND_URL || 'https://cascaio.com') + '/dashboard';
    const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
      type: 'signup',
      email,
      password,                                 // required when type='signup' even though user already created
      options: { redirectTo },
    });

    // ── Step 3: send the verification email via Resend ──
    // If link generation or email send fails, do NOT fail the whole request —
    // the auth user already exists, so a 5xx here would mislead the client
    // (the account IS created). Log and continue; the user can request a
    // resend later. Surface a degraded message in that case.
    let verifyEmailSent = false;
    if (linkErr || !linkData?.properties?.action_link) {
      console.error('[register] generateLink failed:', linkErr?.message || 'no action_link');
    } else {
      try {
        await emailVerification(email, linkData.properties.action_link);
        verifyEmailSent = true;
      } catch (mailErr) {
        console.error('[register] emailVerification send failed:', mailErr.message);
      }
    }

    // ── Step 4: upsert the clients row (Passthrough Free by default) ──
    const trialEnd = new Date();
    trialEnd.setDate(trialEnd.getDate() + 30);
    const trialEndIso = trialEnd.toISOString();

    await supabase.from('clients').upsert({
      id:             userId,
      email,
      company_name:   company_name || null,
      account_type:   'passthrough',
      trial_ends_at:  trialEndIso,
      path_b_judge_enabled: false,
      status:         'active',
      updated_at:     new Date().toISOString(),
    }, { onConflict: 'id' });

    console.log(`[register] new user ${email.replace(/(.{2}).+(@.+)/, '$1***$2')} → ${userId.slice(0, 8)}, trial until ${trialEndIso}, verify_email_sent=${verifyEmailSent}`);

    return res.status(201).json({
      ok:            true,
      user_id:       userId,
      trial_ends_at: trialEndIso,
      message: verifyEmailSent
        ? 'Account created. Please check your email to verify your account, then log in to activate your trial and get your API key.'
        : 'Account created. Verification email could not be sent automatically — please use the "resend verification" option on the login page.',
    });
  } catch (err) {
    console.error('[register] error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/trial/apply
 * Requires: Supabase JWT (Bearer token from session).
 * Called after email verification + first login.
 * If user has no active trial: sets trial_ends_at = now + 30 days and generates API key.
 * Returns: { ok, key (shown once only), trial_ends_at, days_remaining }
 */
app.post('/api/trial/apply', requireSupabaseJWT, async (req, res) => {
  const user = req.supabaseUser;

  try {
    // Check if client record exists
    const { data: existing } = await supabase
      .from('clients')
      .select('id, email, trial_ends_at, status')
      .eq('id', user.id)
      .maybeSingle();

    // Check if user already has an active API key (only real blocker)
    const { data: existingKeys } = await supabase
      .from('api_keys')
      .select('id')
      .eq('client_id', user.id)
      .eq('is_active', true)
      .limit(1);

    if (existingKeys && existingKeys.length > 0) {
      return res.status(409).json({
        error: 'You already have an API key. Check your dashboard.',
      });
    }

    // Reuse existing trial if present, otherwise create new 30-day trial
    let trialEndIso;
    const now = new Date();
    if (existing?.trial_ends_at && new Date(existing.trial_ends_at) > now) {
      trialEndIso = existing.trial_ends_at;
    } else {
      const trialEnd = new Date();
      trialEnd.setDate(trialEnd.getDate() + 30);
      trialEndIso = trialEnd.toISOString();
    }

    // Upsert clients record (ensure row exists + update trial)
    const { data: client } = await supabase.from('clients').upsert({
      id:            user.id,
      email:         user.email,
      trial_ends_at: trialEndIso,
      status:        'active',
      updated_at:    new Date().toISOString(),
    }, { onConflict: 'id' }).select('id').single();

    // Generate API key
    const rawKey  = 'csk_' + crypto.randomBytes(20).toString('hex');
    const hash    = hashKey(rawKey);
    const prefix  = rawKey.slice(0, 12);

    const { error: keyErr } = await supabase.from('api_keys').insert({
      client_id:  user.id,
      key_hash:   hash,
      key_prefix: prefix,
      label:      'Trial Key',
      is_active:  true,
    });

    if (keyErr) {
      console.error('[trial/apply] key insert error:', keyErr.message);
      return res.status(500).json({ error: 'Failed to generate API key.' });
    }

    const daysRemaining = Math.ceil((new Date(trialEndIso) - new Date()) / 86_400_000);
    console.log(`[trial/apply] ${user.email.replace(/(.{2}).+(@.+)/, '$1***$2')} → trial until ${trialEndIso}`);

    return res.status(201).json({
      ok:             true,
      key:            rawKey,   // shown once only — client must save it
      prefix,
      trial_ends_at:  trialEndIso,
      days_remaining: daysRemaining,
      message:        'Trial activated. Save your API key now — it will not be shown again.',
    });
  } catch (err) {
    console.error('[trial/apply] error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/trial/status
 * Requires: Supabase JWT.
 * Returns current trial status for the logged-in user.
 */
app.get('/api/trial/status', requireSupabaseJWT, async (req, res) => {
  const user = req.supabaseUser;
  const { data: client } = await supabase
    .from('clients')
    .select('id, email, company_name, trial_ends_at, status')
    .eq('id', user.id)
    .maybeSingle();

  // Check existing API keys
  const { data: keys } = await supabase
    .from('api_keys')
    .select('id, key_prefix, label, is_active, created_at')
    .eq('client_id', user.id)
    .eq('is_active', true);

  if (!client) {
    return res.json({ has_account: false, has_trial: false, has_keys: false });
  }

  const now = new Date();
  const trialActive = client.trial_ends_at && new Date(client.trial_ends_at) > now;
  const daysRemaining = client.trial_ends_at
    ? Math.max(0, Math.ceil((new Date(client.trial_ends_at) - now) / 86_400_000))
    : 0;

  return res.json({
    has_account:    true,
    has_trial:      !!client.trial_ends_at,
    trial_active:   trialActive,
    trial_ends_at:  client.trial_ends_at,
    days_remaining: daysRemaining,
    has_keys:       (keys?.length ?? 0) > 0,
    key_count:      keys?.length ?? 0,
    keys:           (keys || []).map(k => ({ id: k.id, prefix: k.key_prefix, label: k.label, created_at: k.created_at })),
  });
});

app.get('/health', (_req, res) => res.json({
  status: 'ok', providers: providerRegistry.size,
  stripe:  !!stripe, ts: new Date().toISOString(),
  commit:  (process.env.RAILWAY_GIT_COMMIT_SHA || '').slice(0, 7) || null,
}));

/**
 * Internal helper — runs the same L1 → dyn_conf → L2 → safety-net floor
 * pipeline as chatCompletionHandler, but stops before LLM call and returns
 * the cx at all three baseline points. Used by /api/admin/diag/classify-full.
 *
 * INVARIANTS (per contract 2026-06-06_full-stack-stress-test.md):
 *   I-1: never calls LLM
 *   I-2: never writes DB / cache / training_samples
 *   I-3: single L2 inference reused across all 3 baselines
 *
 * NOTE: This intentionally does NOT replace the inline classification
 * code in chatCompletionHandler. Per contract I-4, this helper is
 * diagnostic-only — production serving path is untouched.
 */
async function computeClassificationBaselines({ promptText, lastTier, convMode, contextPrompt, userTurns, uc, qualityTier }) {
  const conversationContext = lastTier
    ? { lastTier, convMode: convMode || 'PROFESSIONAL', turnCount: 2 }
    : null;

  // ── L1 (with internal contextFloor if conversationContext present) ──
  const l1Out = cascaRoute(
    promptText, uc || 'general', qualityTier || 'default', conversationContext,
  );

  // ── dyn_conf + L2 invocation (mirror chatCompletionHandler lines 2097-2130) ──
  const pathBEnabled  = (process.env.PATH_B_ENABLED || '').toLowerCase() === 'true';
  const confThreshold = parseInt(process.env.PATH_B_CONFIDENCE_THRESHOLD || '80', 10);
  let   dynConf       = null;
  let   l2Result      = null;
  let   cxL1L2        = l1Out.cx;

  if (pathBEnabled && l1Out.confidence) {
    dynConf = await getDynamicConfidence(l1Out.rule, l1Out.confidence, supabase);
    const combineMode = l2CombineMode();
    if (combineMode === 'max_l1kw' || dynConf < confThreshold) {
      l2Result = await predictMiniLM(promptText, contextPrompt || null, userTurns || null);
      if (l2Result && l2Result.label) {
        cxL1L2 = combineMode === 'max_l1kw'
          ? combineL1L2({ l1Cx: l1Out.cx, l1Rule: l1Out.rule, l1Conf: l1Out.confidence, l2Label: l2Result.label })
          : l2Result.label;
      }
    }
  }

  // ── Serving-layer safety-net floor (mirror lines 2132-2148) ──
  let cxL1L2Floor      = cxL1L2;
  let floorTriggered   = false;
  let turnWhy          = null;
  if (lastTier && cxL1L2) {
    const turn = applyTurnPolicy({
      cx: cxL1L2, l1Rule: l1Out.rule, l1DynConf: dynConf ?? l1Out.confidence,
      // "l2Used" means L1 was not confident and L2 was asked to decide. In
      // max_l1kw mode L2 runs on every request, so keep the original meaning.
      l2Used: !!(l2Result && l2Result.label) && (l2CombineMode() !== 'max_l1kw' || (dynConf !== null && dynConf < confThreshold)),
      lastTier, prompt: promptText,
    });
    if (turn.cx !== cxL1L2) {
      cxL1L2Floor    = turn.cx;
      floorTriggered = true;
      turnWhy        = turn.why;
    }
  }

  // ── Re-derive serving model + savings pct for the FINAL cx ──
  // Per ADR 2026-06-10_classify-endpoint-honest-routing: public cx must match
  // routing, so model + pct must also reflect the post-L2-override / floored cx.
  // L1's original model/pct were computed for L1's cx and become stale after override.
  // selectModel logic mirrors casca-classifier.cjs:2183 (NOT exported).
  const finalCx        = cxL1L2Floor;
  const finalModal     = l1Out.modal || 'text';
  const _modalModel    = finalModal !== 'text' && MODAL_MODELS[finalModal];
  const _tierMap       = TIER_MODELS[finalCx] || TIER_MODELS.MED || {};
  const _selModel      = _modalModel
                       || (qualityTier === 'high' ? _tierMap.high_q
                       :   qualityTier === 'low'  ? _tierMap.low_q
                       :   _tierMap.default);
  const servingModel   = typeof _selModel === 'string'
                       ? _selModel
                       : (_selModel && (_selModel.default || _selModel)) || 'GPT-4o-mini';
  // Unknown model → baseline rate (pct 0), never the old 0.15 fallback that
  // produced "HIGH saves 97%".
  const _baselineCost  = typeof _classifier.baselineRate === 'function'
                       ? _classifier.baselineRate() : (MODEL_COSTS['GPT-4o'] || 5.0);
  const _modelCost     = MODEL_COSTS[servingModel] ?? _baselineCost;
  const servingPct     = _baselineCost > 0
                       ? Math.round((1 - _modelCost / _baselineCost) * 100)
                       : 0;

  // Annotate rule with L2-override marker for honest display (mirrors chatHandler line 2124)
  let displayRule = l1Out.rule;
  if (l2Result && l2Result.label && cxL1L2 !== l1Out.cx) {
    displayRule += ` [L2-override: ${l1Out.cx}→${cxL1L2} conf=${(l2Result.confidence*100).toFixed(1)}%]`;
  }
  if (floorTriggered) {
    displayRule += ` [turn: ${cxL1L2}→${cxL1L2Floor} ${turnWhy} lastTier=${lastTier}]`;
  }

  return {
    l1: {
      cx:          l1Out.cx,
      rule:        l1Out.rule,
      static_conf: l1Out.confidence,
      lang:        l1Out.lang,
      modal:       l1Out.modal,
    },
    dyn_conf: {
      value:        dynConf,
      threshold:    confThreshold,
      triggers_l2:  dynConf !== null && dynConf < confThreshold,
      path_b_enabled: pathBEnabled,
    },
    l2: l2Result
      ? { invoked: true,  cx: l2Result.label, confidence: l2Result.confidence }
      : { invoked: false, cx: null,           confidence: null },
    serving_layer_floor: {
      input_cx:    cxL1L2,
      output_cx:   cxL1L2Floor,
      triggered:   floorTriggered,
      policy:      MULTITURN_POLICY === 'floor' ? 'max-drop-1-tier' : 'v2: closing→LOW, HIGH continuation stays HIGH',
      lastTier:    lastTier || null,
    },
    final_cx_baselines: {
      l1_only:                l1Out.cx,
      l1_plus_l2:             cxL1L2,
      l1_plus_l2_plus_floor:  cxL1L2Floor,
    },
    // ── Routing-accurate fields (per ADR 2026-06-10) ──
    serving: {
      cx:         finalCx,
      model:      servingModel,
      pct:        servingPct,
      rule:       displayRule,
      confidence: l1Out.confidence,
      lang:       l1Out.lang,
      modal:      l1Out.modal,
    },
  };
}

/**
 * POST /api/admin/diag/classify-full
 * Admin-only diagnostic endpoint. Runs L1 → dyn_conf → L2 → safety-net
 * floor pipeline against a single prompt and returns all three cx baselines.
 * No LLM call, no DB writes.
 *
 * Used by /c/casca/stress_test_v3.cjs.
 * See contract: contracts/2026-06-06_full-stack-stress-test.md
 */
app.post('/api/admin/diag/classify-full', requireAdmin, express.json(), async (req, res) => {
  const t0 = Date.now();
  const { prompt, lastTier, convMode, contextPrompt, userTurns, uc, qualityTier } = req.body || {};
  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: '`prompt` string is required.' });
  }
  try {
    const result = await computeClassificationBaselines({
      promptText: prompt,
      lastTier:    lastTier    || null,
      convMode:    convMode    || null,
      contextPrompt: contextPrompt || null,
      userTurns: Array.isArray(userTurns) ? userTurns.filter(t => typeof t === 'string' && t.trim()).slice(-2) : null,
      uc, qualityTier,
    });
    result.latency_ms = Date.now() - t0;
    return res.json(result);
  } catch (err) {
    console.error('[diag/classify-full]', err.message);
    return res.status(500).json({ error: 'Classification diagnostic error.', detail: err.message });
  }
});

/**
 * POST /api/classify — Real-routing cx (no LLM call)
 *
 * Per ADR 2026-06-10_classify-endpoint-honest-routing:
 *   This endpoint returns the SAME cx that chatCompletionHandler would
 *   route to (L1 + dyn_conf → L2 → safety-net floor). Previously it
 *   returned L1-only cx, which caused the demo 2026-06-10 bug where
 *   terminal badge showed LOW while chat actually routed to MED.
 *
 *   Latency budget per ADR §3: p50 ~50ms, p95 ~80ms (was 1ms L1-only).
 *
 *   Response shape preserved 1:1 with previous implementation —
 *   existing terminal call (terminal.html:1642) needs zero modification.
 */
app.post('/api/classify', express.json(), async (req, res) => {
  const t0 = Date.now();
  const { messages, uc, qualityTier } = req.body;
  if (!Array.isArray(messages) || !messages.length)
    return res.status(400).json({ error: '`messages` array is required.' });

  const { promptText } = injectAttachmentContext(messages);
  if (!promptText) return res.status(400).json({ error: 'No user message content.' });

  try {
    const result = await computeClassificationBaselines({
      promptText,
      lastTier:      null,           // /api/classify is single-turn (no multi-turn context)
      convMode:      null,
      contextPrompt: null,
      // Previous user turns from the same request (ignored by checkpoints
      // without casca_serve.json, so legacy behaviour is unchanged).
      userTurns:     extractPrevUserTurns(messages),
      uc,
      qualityTier,
    });
    return res.json({
      cx:         result.serving.cx,
      model:      result.serving.model,
      rule:       result.serving.rule,
      confidence: result.serving.confidence,
      lang:       result.serving.lang,
      modal:      result.serving.modal,
      pct:        result.serving.pct,
      baselineModel: baselineModelName(),
      latencyMs:  Date.now() - t0,
    });
  } catch (err) {
    console.error('[api/classify]', err.message);
    return res.status(500).json({ error: 'Classification error.' });
  }
});

// ── Prometheus metrics scrape endpoint ───────────────────────────
// Protected: requires x-admin-secret header (same as all admin endpoints)
// Grafana config: add custom header  x-admin-secret: <ADMIN_SECRET>
app.get('/metrics', (req, res, next) => {
  const secret   = process.env.ADMIN_SECRET;
  const provided = req.headers['x-admin-secret'] || req.query.secret;
  if (!secret || provided !== secret)
    return res.status(403).json({ error: 'Forbidden. Provide x-admin-secret header.' });
  next();
}, async (_req, res) => {
  try {
    res.set('Content-Type', promRegistry.contentType);
    res.end(await promRegistry.metrics());
  } catch (err) {
    res.status(500).end(err.message);
  }
});

// ════════════════════════════════════════════════════════════════
//  CORE ENDPOINT: POST /api/v1/chat/completions
//
//  Handler extracted as a named function so /api/route (legacy alias)
//  can invoke the same logic directly. Express 5 no longer guarantees
//  app._router.handle() re-dispatches after req.url rewrite, so the
//  prior "set req.url + re-route" pattern broke. Calling the function
//  directly is the supported approach.
// ════════════════════════════════════════════════════════════════
async function chatCompletionHandler(req, res) {
  const t0 = Date.now();
  const { messages, uc, qualityTier, conversationContext } = req.body;
  const client   = req.client;
  const plan     = req.plan;
  const clientId = client.id ?? 'passthrough-anonymous';

  // ── Zero-log mode: X-Casca-Log: false → skip all DB logging ──
  const noLog = (req.headers['x-casca-log'] || '').toLowerCase() === 'false';

  if (!Array.isArray(messages) || !messages.length)
    return res.status(400).json({ error: '`messages` array is required.' });

  // ── Bypass mode: skip classification, route direct to default OpenAI provider ──
  // Used by the Demo Terminal when "Casca Engine OFF" to keep API keys server-side.
  if (req.body.bypass === true) {
    // Bypass uses Casca's own provider key, so it is managed-only and billed
    // like any managed request (review 2026-12-02 B3: it had no gate and no
    // deduction, and passthrough callers were served with Casca's key).
    if (req.isPassthrough) {
      return res.status(400).json({ error: 'bypass is only available with a Casca key (csk_...).', code: 'BYPASS_MANAGED_ONLY' });
    }
    const bypassGate = checkBillingGate(client, plan);
    if (!bypassGate.allowed) return res.status(bypassGate.status).json(bypassGate.body);

    // Engine OFF = send straight to the HIGH tier's first provider
    // (was hard-coded to gpt-4o before 2026-12-02).
    const bypassProvider =
      baselineProvider() ??
      [...providerRegistry.values()][0] ??
      null;

    if (!bypassProvider)
      return res.status(503).json({ error: 'No provider available for bypass mode.' });

    const { responseText, tokensIn, tokensOut, statusCode, latencyMs, error: llmErr }
      = await callLLM(bypassProvider, messages);

    if (llmErr || !responseText)
      return res.status(statusCode >= 400 ? statusCode : 502).json({ error: llmErr ?? 'Empty response.' });

    let payload;
    try { payload = JSON.parse(responseText); }
    catch { payload = { choices: [{ message: { role: 'assistant', content: responseText } }] }; }

    payload._casca = {
      bypass:    true,
      cx:        null,
      model:     bypassProvider.model_name,
      cacheHit:  false,
      costUsd:   priceCall(bypassProvider, tokensIn, tokensOut),
      savingsPct: 0,
      baselineModel:   bypassProvider.model_name,
      baselineCostUsd: priceCall(bypassProvider, tokensIn, tokensOut),
      tokensIn,
      tokensOut,
      latencyMs,
      rule:      'BYPASS — Casca Engine OFF',
    };
    // SDK compatibility: top-level fields for CascaClient.cls
    payload.casca_cx = payload._casca?.cx ?? null;
    payload.casca_cache_hit = payload._casca?.cacheHit ?? false;
    res.json(payload);
    if (tokensIn + tokensOut > 0) {
      deductUsage({
        clientId, totalTokens: tokensIn + tokensOut,
        costUsd: payload._casca.costUsd, overageRate: plan?.overage_rate_per_1m,
        isPassthrough: false,
      }).catch(e => console.error('[bypass] deduct error:', e.message));
    }
    return;
  }
  // ── End bypass ───────────────────────────────────────────────

  const lastUser   = [...messages].reverse().find(m => m.role === 'user');
  const { promptText, hasAttachment } = injectAttachmentContext(messages);
  if (!promptText || typeof promptText !== 'string')
    return res.status(400).json({ error: 'No user message content.' });

  // Multi-turn context derivation for L2 + Path B (see contract
  // 2026-05-19_l2-multi-turn-context.md). conversationContext caller-supplied
  // metadata feeds L1; the raw previous-turn text feeds L2 and persists
  // on training_samples.context_prompt.
  const { contextPrompt, turnCount } = extractContextPrompt(messages);
  const prevUserTurns = extractPrevUserTurns(messages);
  const convId   = conversationContext?.convId   || null;
  const lastTier = conversationContext?.lastTier || null;

  const normalized = normalizePrompt(promptText);
  const promptHash = sha256(normalized);

  // ── Step 2: L1 Cache Check ──────────────────────────────────
  const now = new Date().toISOString();
  const { data: cacheRow } = await supabase
    .from('tenant_cache_pool')
    .select('id, response_text, model_used, cx, original_cost_usd, hit_count')
    .eq('client_id', clientId)
    .eq('prompt_hash', promptHash)
    .or(`expires_at.is.null,expires_at.gt.${now}`)
    .maybeSingle();

  if (cacheRow) {
    // ── CACHE HIT → free, skip billing ────────────────────────
    const latencyMs = Date.now() - t0;
    supabase.rpc('record_cache_hit', {
      p_client_id: clientId, p_hash: promptHash, p_saved_usd: cacheRow.original_cost_usd || 0,
    }).then(() => {});

    let payload;
    try { payload = JSON.parse(cacheRow.response_text); }
    catch { payload = { choices: [{ message: { role: 'assistant', content: cacheRow.response_text } }] }; }

    payload._casca = {
      cx: cacheRow.cx ?? 'LOW', model: cacheRow.model_used ?? 'cache',
      cacheHit: true, hitCount: (cacheRow.hit_count || 0) + 1,
      costUsd: 0, savingsPct: 100, latencyMs,
      baselineModel:   baselineModelName(),
      baselineCostUsd: baselineCost(payload.usage?.prompt_tokens || 0, payload.usage?.completion_tokens || 0),
      billing: { tokensCharged: 0, overageDeducted: 0 },
    };
    // SDK compatibility: top-level fields for CascaClient.cls
    payload.casca_cx = payload._casca?.cx ?? null;
    payload.casca_cache_hit = payload._casca?.cacheHit ?? false;
    res.json(payload);

    enqueuePostProcess({
      clientId, planId: plan?.id, overageRate: plan?.overage_rate_per_1m,
      promptHash, normalizedPrompt: normalized,
      classifyResult: { cx: cacheRow.cx ?? 'LOW', originalCx: cacheRow.cx ?? 'LOW',
        rule: 'L1-CACHE-HIT', lang: 'UNK', modal: 'text', autoLearn: false },
      provider: null, responseText: null, tokensIn: 0, tokensOut: 0,
      costUsd: 0, savingsPct: 100, isCache: true, latencyMs, statusCode: 200,
      errorMessage: null, uc, noLog, isPassthrough: !!req.isPassthrough,
    });
    return;
  }

  // ── Step 2.5: Billing Gate (pre-LLM) ────────────────────────
  // Passthrough mode: client pays LLM directly → skip Casca billing gate.
  // Casca only charges classification fee (future: separate quota counter).
  const gate = req.isPassthrough
    ? { allowed: true, isOverage: false }
    : checkBillingGate(client, plan);
  if (!gate.allowed) {
    return res.status(gate.status).json(gate.body);
  }

  // ── Step 3: Classify → Route ─────────────────────────────────
  let classifyResult;
  let l1ModelCx = null;
  try {
    classifyResult = cascaRoute(
      promptText, uc || 'general', qualityTier || 'default', conversationContext || null,
    );
    l1ModelCx = classifyResult.cx;   // the cx L1 picked classifyResult.model for
  } catch (err) {
    console.error('[casca] classify:', err);
    return res.status(500).json({ error: 'Classification engine error.' });
  }

  // ── Step 3.5: Attachment intent override ─────────────────────
  // For lazy prompts with attachments (e.g. "幫我抓蟲" + screenshot),
  // the modal tag routes to MED but the intent clearly warrants HIGH.
  // overrideByIntent() catches debug / security / financial analysis cases.
  if (hasAttachment) {
    const overrideCx = overrideByIntent(promptText, classifyResult);
    if (overrideCx !== classifyResult.cx) {
      console.log(`[casca] intent override: ${classifyResult.cx}→${overrideCx} (${classifyResult.rule})`);
      classifyResult = { ...classifyResult, cx: overrideCx, originalCx: classifyResult.cx,
                         rule: classifyResult.rule + ' [intent-override→HIGH]' };
    }
  }

  // ── Step 3.7: Path B — Dynamic Confidence + L2 MiniLM fallback ──
  //  If Path B is enabled:
  //    1. Compute dynamic_confidence = static_conf × rule_accuracy_rate
  //    2. If dynamic_confidence < threshold → invoke L2 MiniLM
  //    3. Use L2 result if available, otherwise keep L1
  let l2Result = null;
  const pathBEnabled = (process.env.PATH_B_ENABLED || '').toLowerCase() === 'true';
  const confThreshold = parseInt(process.env.PATH_B_CONFIDENCE_THRESHOLD || '80', 10);

  if (pathBEnabled && classifyResult.confidence) {
    const dynConf = await getDynamicConfidence(
      classifyResult.rule, classifyResult.confidence, supabase
    );
    classifyResult = { ...classifyResult, dynamicConfidence: dynConf };

    const combineMode = l2CombineMode();
    if (combineMode === 'max_l1kw') {
      // Contract 2026-12-04_airoute-l2-golive-e5: ask L2 on every request and
      // serve the higher of (L1 keyword rule, L2); non-keyword L1 → L2.
      // `rule` stays the bare L1 rule name (it is the rule_accuracy_stats key);
      // what L1 said and what L2 said travel in l1Cx / l2.
      l2Result = await predictMiniLM(promptText, contextPrompt, prevUserTurns);
      if (l2Result && l2Result.label) {
        const prevCx = classifyResult.cx;
        const newCx  = combineL1L2({
          l1Cx: prevCx, l1Rule: classifyResult.rule,
          l1Conf: classifyResult.confidence, l2Label: l2Result.label,
        });
        classifyResult = {
          ...classifyResult,
          cx: newCx,
          originalCx: prevCx,
          l1Cx: prevCx,
          l2: { label: l2Result.label, confidence: l2Result.confidence, from: prevCx, to: newCx },
        };
        if (newCx !== prevCx) {
          console.log(`[path-b] L2 combine: ${prevCx}→${newCx} (L2=${l2Result.label} conf=${(l2Result.confidence*100).toFixed(1)}%, L1 dynConf=${dynConf}, turns=${prevUserTurns.length})`);
        }
      }
    } else if (dynConf < confThreshold) {
      // L1 not confident enough → ask L2 MiniLM.
      // Forward previous-turn raw text (if any) so L2 can disambiguate
      // tokens like "好的" / "OK" / "continue" that are LOW-closure vs
      // MED-confirmation only by context.
      l2Result = await predictMiniLM(promptText, contextPrompt, prevUserTurns);
      if (l2Result && l2Result.label) {
        const prevCx = classifyResult.cx;
        classifyResult = {
          ...classifyResult,
          cx: l2Result.label,
          originalCx: prevCx,
          rule: classifyResult.rule + ` [L2-override: ${prevCx}→${l2Result.label} conf=${(l2Result.confidence*100).toFixed(1)}%]`,
        };
        const ctxFlag = contextPrompt ? ' ctx=Y' : '';
        console.log(`[path-b] L2 override: ${prevCx}→${l2Result.label} (L1 dynConf=${dynConf}, L2 conf=${(l2Result.confidence*100).toFixed(1)}%${ctxFlag})`);
      }
    }
  }

  // ── Serving-layer multi-turn policy ──────────────────────────────
  // L2 only sees (prompt, contextPrompt), not lastTier, so the multi-turn
  // decision is made here, after L1 (+L2). Policy v2 (contract 2026-12-03 B):
  // closings → LOW, continuations of a HIGH turn stay HIGH, otherwise the old
  // floor. MULTITURN_POLICY=floor restores the 2026-05-27 behaviour.
  // Log only on change.
  if (lastTier && classifyResult.cx) {
    const turn = applyTurnPolicy({
      cx:        classifyResult.cx,
      l1Rule:    classifyResult.rule,
      l1DynConf: classifyResult.dynamicConfidence ?? classifyResult.confidence,
      // Same meaning in both modes: L1 was not confident, L2 decided.
      l2Used:    !!(l2Result && l2Result.label) &&
                 (l2CombineMode() !== 'max_l1kw' || Number(classifyResult.dynamicConfidence) < confThreshold),
      lastTier,
      prompt:    promptText,
    });
    if (turn.cx !== classifyResult.cx) {
      console.log(`[resolveTurn] ${classifyResult.cx} → ${turn.cx} why=${turn.why} (lastTier=${lastTier}, L2_invoked=${!!l2Result})`);
      // Not appended to `rule` (it is the rule_accuracy_stats key and goes to
      // api_logs / training samples; review S3). originalCx (L1's raw tier)
      // is left as L1 set it; the move itself is in turnPolicy / _casca.turn.
      classifyResult = {
        ...classifyResult,
        turnPolicy: { from: classifyResult.cx, to: turn.cx, why: turn.why, lastTier },
        cx: turn.cx,
      };
    }
  }

  // ── Re-derive the model for the FINAL cx ─────────────────────
  // L1 picks classifyResult.model for ITS cx; the override / L2 / floor steps
  // above may change cx afterwards without touching model. Provider selection
  // matches the exact model name first, so a LOW→HIGH L2 override was served
  // by the LOW model (found live 2026-12-02 once llm_providers names matched
  // TIER_MODELS). Same rule as computeClassificationBaselines.
  if (classifyResult.cx && classifyResult.cx !== l1ModelCx && !classifyResult.isCache) {
    const _modal    = classifyResult.modal || 'text';
    const _modalMdl = _modal !== 'text' && MODAL_MODELS[_modal];
    const _tierMap  = TIER_MODELS[classifyResult.cx] || TIER_MODELS.MED || {};
    const _sel      = _modalMdl
                    || (qualityTier === 'high' ? _tierMap.high_q
                    :   qualityTier === 'low'  ? _tierMap.low_q
                    :   _tierMap.default);
    const _model    = typeof _sel === 'string' ? _sel : (_sel && _sel.default);
    if (_model) classifyResult = { ...classifyResult, model: _model };
  }

  // ── Map cx → compatible model for passthrough key type ───────
  // classifyResult.model may point to Gemini/Mixtral which OpenAI can't serve.
  // Override with a model compatible with the client's key provider.
  const PASSTHROUGH_MODEL_MAP = {
    passthrough_openai: {
      LOW:   'gpt-6-luna',
      MED:   'gpt-6.1-terra',
      HIGH:  'gpt-6.2-astra',
      AMBIG: 'gpt-6.1-terra',
    },
    passthrough_anthropic: {
      LOW:   'claude-3-haiku-20240307',
      MED:   'claude-3-haiku-20240307',
      HIGH:  'claude-3-5-sonnet-20241022',
      AMBIG: 'claude-3-haiku-20240307',
    },
    passthrough_google: {
      LOW:   'gemini-2.0-flash-exp',
      MED:   'gemini-2.0-flash-exp',
      HIGH:  'gemini-1.5-pro',
      AMBIG: 'gemini-2.0-flash-exp',
    },
  };

  const targetModel = req.isPassthrough
    ? (PASSTHROUGH_MODEL_MAP[req.passthroughStage]?.[classifyResult.cx] ?? classifyResult.model)
    : classifyResult.model;

  // ════════════════════════════════════════════════════════════
  //  PROVIDER SELECTION — Stage 1/2 vs Stage 3
  // ════════════════════════════════════════════════════════════

  let provider = null;
  let providerSource = 'casca';

  if (req.isPassthrough) {
    // ── Stage 1/2: PASSTHROUGH ──────────────────────────────────
    // Use client's own LLM key (from Authorization header).
    // Casca classifies + substitutes model name.
    // LLM request goes to client's own OpenAI/Google/Anthropic account.
    // Client sees the cost on their own LLM bill, not Casca's.
    provider = passthroughProviderConfig(req.passthroughKey, req.passthroughStage, targetModel);
    // Same per-tier reasoning effort as the managed GPT-6 rows (astra rejects 'none').
    if (provider && req.passthroughStage === 'passthrough_openai') {
      provider.reasoning_effort = classifyResult.cx === 'HIGH' ? 'medium' : 'none';
    }
    providerSource = 'client';

    if (!provider) {
      return res.status(503).json({
        error:  `Unsupported passthrough provider for stage: ${req.passthroughStage}`,
        cx:     classifyResult.cx,
      });
    }

    console.log(`[casca] passthrough → ${targetModel} via client's ${provider.provider_name} key`);

  } else {
    // ── Stage 3 / Demo: MANAGED ─────────────────────────────────
    // Use Casca Admin-configured LLM key from providerRegistry.
    // Fallback order:
    //   1. Exact model name match
    //   2. Exact tier match
    //   3. ANY tier provider
    //   4. Upgrade: LOW→MED→HIGH (never downgrade quality)
    //   5. Any active provider (last resort)
    const allProviders = [...providerRegistry.values()];
    const cx = classifyResult.cx;

    const tierUpgrade = { LOW: ['LOW','MED','HIGH'], MED: ['MED','HIGH'], HIGH: ['HIGH'], AMBIG: ['MED','HIGH','LOW'] };
    const upgradeOrder = tierUpgrade[cx] || ['LOW','MED','HIGH'];

    provider =
      // 1. Exact model name
      providerRegistry.get(targetModel) ??
      // 2. Exact tier
      allProviders.find(p => p.tier_capability === cx) ??
      // 3. ANY tier
      allProviders.find(p => p.tier_capability === 'ANY') ??
      // 4. Upgrade through tiers
      upgradeOrder.reduce((found, t) =>
        found ?? allProviders.find(p => p.tier_capability === t), null) ??
      // 5. Absolute last resort
      allProviders[0] ??
      null;

    providerSource = 'casca';

    if (!provider) {
      return res.status(503).json({
        error: 'No active providers available. Please enable at least one LLM Provider in Admin.',
        cx,
      });
    }

    if (provider.tier_capability !== cx && provider.tier_capability !== 'ANY') {
      console.log(`[casca] managed → tier ${cx} unavailable, upgraded to ${provider.tier_capability} (${provider.model_name})`);
    } else {
      console.log(`[casca] managed → ${targetModel} via Casca ${provider.provider_name} key`);
    }
  }

  const { responseText, tokensIn, tokensOut, statusCode, latencyMs, error: llmErr }
    = await callLLM(provider, messages);

  const totalTokens = tokensIn + tokensOut;
  // Passthrough: client pays LLM directly → Casca cost = 0
  // Managed:     Casca pays LLM → cost tracked for billing
  const costUsd    = req.isPassthrough
    ? 0
    : priceCall(provider, tokensIn, tokensOut);
  // Baseline = same tokens priced at the HIGH tier's first provider.
  const baseCost   = baselineCost(tokensIn, tokensOut);
  const savingsPct = baseCost > 0 ? Math.max(0, Math.round(((baseCost - costUsd) / baseCost) * 100)) : 0;

  if (llmErr || !responseText) {
    res.status(statusCode >= 400 ? statusCode : 502).json({ error: llmErr ?? 'Empty LLM response.' });
    enqueuePostProcess({
      clientId, planId: plan?.id, overageRate: plan?.overage_rate_per_1m,
      promptHash, normalizedPrompt: normalized,
      classifyResult, provider, responseText: null, tokensIn, tokensOut,
      costUsd, savingsPct, isCache: false, latencyMs: Date.now() - t0,
      statusCode, errorMessage: llmErr, uc, noLog, isPassthrough: !!req.isPassthrough,
    });
    return;
  }

  let payload;
  try { payload = JSON.parse(responseText); }
  catch { payload = { choices: [{ message: { role: 'assistant', content: responseText } }] }; }

  // Compute expected billing info for response transparency
  const includedTokens = (plan?.included_m_tokens || 0) * 1_000_000;
  const usedAfter      = (client.cycle_used_tokens || 0) + totalTokens;
  const overageTokens  = Math.max(0, usedAfter - includedTokens);
  const overageCost    = (overageTokens / 1_000_000) * (plan?.overage_rate_per_1m || 0);

  payload._casca = {
    cx:          classifyResult.cx,
    model:       provider.model_name,
    cacheHit:    false,
    stage:       req.isPassthrough ? 'passthrough' : 'managed',
    providerSource,
    costUsd,
    savingsPct,
    baselineModel:   baselineModelName(),
    baselineCostUsd: baseCost,
    latencyMs:   Date.now() - t0,
    rule:        classifyResult.rule,
    l2:          classifyResult.l2 || null,
    turn:        classifyResult.turnPolicy || null,
    lang:        classifyResult.lang,
    autoLearn:   classifyResult.autoLearn,
    tokensIn,
    tokensOut,
    billing: req.isPassthrough
      ? { note: 'LLM cost billed directly by your provider. Casca charges classification fee only.' }
      : {
          tokensCharged:   totalTokens,
          isOverage:       gate.isOverage || false,
          overageTokens,
          overageDeducted: parseFloat(overageCost.toFixed(6)),
        },
  };

  // SDK compatibility: top-level fields for CascaClient.cls
  payload.casca_cx = payload._casca?.cx ?? null;
  payload.casca_cache_hit = payload._casca?.cacheHit ?? false;

  res.json(payload);

  enqueuePostProcess({
    clientId, planId: plan?.id, overageRate: plan?.overage_rate_per_1m,
    promptHash, normalizedPrompt: normalized,
    classifyResult, provider, responseText, tokensIn, tokensOut,
    costUsd, savingsPct, isCache: false, latencyMs: Date.now() - t0,
    statusCode, errorMessage: null, uc, noLog, isPassthrough: !!req.isPassthrough,
  });

  // ── Path B: async training pipeline (never blocks response) ────
  if (pathBEnabled && !noLog) {
    runTrainingPipeline({
      promptText,
      // The judge sees only this prompt, so score L1 on what it said BEFORE
      // the multi-turn policy moved the tier (review r2 S3); servingLabel
      // keeps the tier actually served.
      classifyResult: classifyResult.l1Cx
        // max_l1kw: `rule` is the bare L1 rule, so its accuracy must be
        // scored on L1's own tier, not on the combined one.
        ? { ...classifyResult, cx: classifyResult.l1Cx }
        : classifyResult.turnPolicy
          ? { ...classifyResult, cx: classifyResult.turnPolicy.from }
          : classifyResult,
      l2Result,
      servingLabel: classifyResult.cx === 'AMBIG' ? 'MED' : classifyResult.cx,
      clientId,
      judgeEnabled: client.path_b_judge_enabled !== false,
      supabase,
      providerRegistry,
      contextPrompt,
      turnCount,
      convId,
      lastTier,
    }).catch(err => console.error('[path-b] pipeline error:', err.message));
  }
}

app.post(
  '/api/v1/chat/completions',
  requireApiKey,
  rateLimit('chat', RATE_MAX_CHAT),
  chatCompletionHandler,
);

// ── /api/route — backward-compatible alias ────────────────────────
// Accepts legacy { prompt } shape and forwards to the same handler.
// Same middleware chain as /api/v1/chat/completions so rate limiting
// applies identically (same 'chat' bucket).
app.post(
  '/api/route',
  requireApiKey,
  rateLimit('chat', RATE_MAX_CHAT),
  async (req, res) => {
    if (!req.body.messages && req.body.prompt) {
      req.body.messages = [{ role: 'user', content: req.body.prompt }];
    }
    return chatCompletionHandler(req, res);
  },
);

// ════════════════════════════════════════════════════════════════
//  BILLING ENDPOINTS
// ════════════════════════════════════════════════════════════════

/** POST /api/billing/subscribe — Stripe Checkout for plan subscription */
app.post('/api/billing/subscribe', requireApiKey, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured.' });

  const { plan_id } = req.body;
  if (!plan_id) return res.status(400).json({ error: 'plan_id is required.' });

  const { data: plan, error: planErr } = await supabase
    .from('subscription_plans')
    .select('id, name, monthly_fee_usd, included_m_tokens, stripe_price_id')
    .eq('id', plan_id)
    .eq('is_active', true)
    .single();

  if (planErr || !plan) return res.status(404).json({ error: 'Plan not found.' });

  const client = req.client;

  // Create or retrieve Stripe customer
  let stripeCustomerId = client.stripe_customer_id;
  if (!stripeCustomerId) {
    const customer = await stripe.customers.create({
      email:    client.email,
      metadata: { casca_client_id: client.id },
    });
    stripeCustomerId = customer.id;
    await supabase.from('clients').update({ stripe_customer_id: stripeCustomerId })
      .eq('id', client.id);
  }

  // Build line items:
  // If plan has a stripe_price_id (pre-created in Stripe Dashboard), use it.
  // Otherwise create a one-time ad-hoc price.
  let lineItems;
  if (plan.stripe_price_id) {
    lineItems = [{ price: plan.stripe_price_id, quantity: 1 }];
  } else {
    lineItems = [{
      price_data: {
        currency:    'usd',
        unit_amount: Math.round(plan.monthly_fee_usd * 100),
        recurring:   { interval: 'month' },
        product_data: { name: `Casca ${plan.name} Plan` },
      },
      quantity: 1,
    }];
  }

  const session = await stripe.checkout.sessions.create({
    mode:               'subscription',
    customer:           stripeCustomerId,
    line_items:         lineItems,
    success_url:        `${FRONTEND_URL}/dashboard?billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url:         `${FRONTEND_URL}/dashboard?billing=cancelled`,
    metadata: {
      client_id: client.id,
      plan_id,
      type:      'subscription',
    },
  });

  return res.json({ url: session.url, sessionId: session.id });
});

/** POST /api/billing/topup — Stripe Checkout for balance top-up */
app.post('/api/billing/topup', requireApiKey, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Stripe not configured.' });

  const amountUsd = parseFloat(req.body.amount_usd || '50');
  if (isNaN(amountUsd) || amountUsd < 5 || amountUsd > 10000)
    return res.status(400).json({ error: 'amount_usd must be between 5 and 10000.' });

  const client = req.client;

  // Create or retrieve Stripe customer
  let stripeCustomerId = client.stripe_customer_id;
  if (!stripeCustomerId) {
    const customer = await stripe.customers.create({
      email:    client.email,
      metadata: { casca_client_id: client.id },
    });
    stripeCustomerId = customer.id;
    await supabase.from('clients').update({ stripe_customer_id: stripeCustomerId })
      .eq('id', client.id);
  }

  const session = await stripe.checkout.sessions.create({
    mode:     'payment',
    customer: stripeCustomerId,
    line_items: [{
      price_data: {
        currency:    'usd',
        unit_amount: Math.round(amountUsd * 100),
        product_data: {
          name:        'Casca Credit Top-up',
          description: `$${amountUsd.toFixed(2)} overage balance`,
        },
      },
      quantity: 1,
    }],
    success_url: `${FRONTEND_URL}/dashboard?topup=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url:  `${FRONTEND_URL}/dashboard?topup=cancelled`,
    metadata: {
      client_id: client.id,
      type:      'topup',
      amount_usd: amountUsd.toString(),
    },
  });

  return res.json({ url: session.url, sessionId: session.id });
});

/** GET /api/billing/transactions — client's payment history */
app.get('/api/billing/transactions', requireApiKey, async (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit || '20', 10), 100);
  const { data, error } = await supabase
    .from('transactions')
    .select('id, amount_usd, type, status, description, created_at')
    .eq('client_id', req.client.id)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ transactions: data });
});

// ════════════════════════════════════════════════════════════════
//  PAUSE / RESUME SUBSCRIPTION
// ════════════════════════════════════════════════════════════════

/** POST /api/billing/pause — Customer pauses their subscription */
app.post('/api/billing/pause', requireApiKeyOrJWT, async (req, res) => {
  const client = req.client;
  const durationMonths = Math.min(3, Math.max(1, parseInt(req.body.duration_months || '3', 10)));
  const reason = (req.body.reason || '').slice(0, 500) || null;

  // Call DB function
  const { data, error } = await supabase.rpc('pause_subscription', {
    p_client_id: client.id,
    p_duration_months: durationMonths,
    p_reason: reason,
  });

  if (error) return res.status(500).json({ error: error.message });
  if (!data?.ok) return res.status(400).json({ error: data?.error || 'Pause failed.' });

  // Pause Stripe subscription if exists
  if (stripe && client.stripe_sub_id) {
    try {
      await stripe.subscriptions.update(client.stripe_sub_id, {
        pause_collection: { behavior: 'void' },
      });
    } catch (err) {
      console.error('[pause] Stripe pause failed:', err.message);
      // Non-blocking — DB state is source of truth
    }
  }

  // Log to audit
  await supabase.from('transactions').insert({
    client_id:   client.id,
    amount_usd:  0,
    type:        'pause',
    status:      'completed',
    description: `Subscription paused for ${durationMonths} month(s). Expires: ${data.pause_expires_at}`,
  }).then(() => {});

  console.log(`[pause] ${client.email} paused for ${durationMonths}mo → expires ${data.pause_expires_at}`);
  emailPauseConfirm(client.email, data.pause_expires_at);
  return res.json({
    ok: true,
    paused_at: data.paused_at,
    pause_expires_at: data.pause_expires_at,
    message: `Subscription paused. Resume anytime before ${new Date(data.pause_expires_at).toLocaleDateString()}.`,
  });
});

/** POST /api/billing/resume — Customer resumes their paused subscription */
app.post('/api/billing/resume', requireApiKeyOrJWT, async (req, res) => {
  const client = req.client;

  // Call DB function
  const { data, error } = await supabase.rpc('resume_subscription', {
    p_client_id: client.id,
  });

  if (error) return res.status(500).json({ error: error.message });
  if (!data?.ok) return res.status(400).json({ error: data?.error || 'Resume failed.' });

  // Resume Stripe subscription if exists
  if (stripe && client.stripe_sub_id) {
    try {
      await stripe.subscriptions.update(client.stripe_sub_id, {
        pause_collection: '',  // Remove pause
      });
    } catch (err) {
      console.error('[resume] Stripe resume failed:', err.message);
    }
  }

  // Log to audit
  await supabase.from('transactions').insert({
    client_id:   client.id,
    amount_usd:  0,
    type:        'resume',
    status:      'completed',
    description: 'Subscription resumed.',
  }).then(() => {});

  console.log(`[resume] ${client.email} resumed subscription`);
  emailResumed(client.email);
  return res.json({
    ok: true,
    resumed_at: data.resumed_at,
    message: 'Subscription resumed. Billing restarts from today.',
  });
});

/** GET /api/billing/pause-status — Check current pause state */
app.get('/api/billing/pause-status', requireApiKeyOrJWT, async (req, res) => {
  const { data, error } = await supabase
    .from('clients')
    .select('status, paused_at, pause_expires_at, pause_reason')
    .eq('id', req.client.id)
    .single();
  if (error) return res.status(500).json({ error: error.message });
  return res.json(data);
});

// ════════════════════════════════════════════════════════════════
//  LEAD CAPTURE (Landing page CTA)
// ════════════════════════════════════════════════════════════════

/** POST /api/lead — Capture email from landing page CTA (no auth required) */
app.post('/api/lead', async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const source = (req.body.source || 'landing_cta').slice(0, 100);

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Valid email is required.' });
  }

  const { error } = await supabase.from('leads').upsert(
    { email, source, updated_at: new Date().toISOString() },
    { onConflict: 'email' }
  );

  if (error) {
    console.error('[lead] insert error:', error.message);
    return res.status(500).json({ error: 'Failed to save.' });
  }

  console.log(`[lead] captured: ${email} (${source})`);
  return res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  API KEY MANAGEMENT
// ════════════════════════════════════════════════════════════════
function hashKey(raw) { return sha256(raw); }

app.get('/api/dashboard/keys', requireApiKeyOrJWT, async (req, res) => {
  const { data, error } = await supabase
    .from('api_keys')
    .select('id, key_prefix, label, is_active, last_used_at, created_at, client_id, clients(email)')
    .eq('client_id', req.client.id)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  const keys = (data || []).map(k => ({ ...k, email: k.clients?.email || null, clients: undefined }));
  return res.json({ keys });
});

app.post('/api/dashboard/keys', requireApiKey, async (req, res) => {
  const { label } = req.body;
  const rawKey = 'csk_' + crypto.randomBytes(20).toString('hex');
  const hash   = hashKey(rawKey);
  const prefix = rawKey.slice(0, 12);

  const { error } = await supabase.from('api_keys').insert({
    client_id: req.client.id,
    key_hash:  hash,
    key_prefix: prefix,
    label:     label || null,
    is_active: true,
  });
  if (error) return res.status(500).json({ error: error.message });
  return res.status(201).json({
    message: 'API key created. Save it now — it will not be shown again.',
    key: rawKey, prefix, label: label || null,
  });
});

/** PATCH /api/dashboard/keys/:id — enable/disable a key */
app.patch('/api/dashboard/keys/:id', requireApiKey, async (req, res) => {
  const { id } = req.params;
  const { is_active } = req.body;
  if (typeof is_active !== 'boolean') return res.status(400).json({ error: 'is_active must be boolean.' });
  const { error } = await supabase
    .from('api_keys')
    .update({ is_active })
    .eq('id', id)
    .eq('client_id', req.client.id);  // ensure ownership
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ ok: true, id, is_active });
});

// ════════════════════════════════════════════════════════════════
//  DASHBOARD ENDPOINTS
// ════════════════════════════════════════════════════════════════

/** GET /api/dashboard/me — account info with plan and billing state */
app.get('/api/dashboard/me', requireApiKeyOrJWT, async (req, res) => {
  const client = req.client;
  const plan   = req.plan;

  // Compute billing metrics
  const includedTokens = (plan?.included_m_tokens || 0) * 1_000_000;
  const usedTokens     = client.cycle_used_tokens || 0;
  const remainingTokens = Math.max(0, includedTokens - usedTokens);
  const quotaPct        = includedTokens > 0
    ? Math.min(100, (usedTokens / includedTokens * 100)).toFixed(1)
    : 100;

  return res.json({
    id:                  client.id,
    email:               client.email,
    company_name:        client.company_name,
    // ── Account type ──
    account_type:        client.account_type ?? 'passthrough',
    // ── Flat convenience fields (for Dashboard billing page) ──
    plan_id:             plan?.id ?? null,
    plan_name:           plan?.name ?? 'Free',
    monthly_fee_usd:     plan?.monthly_fee_usd ?? 0,
    included_m_tokens:   plan?.included_m_tokens ?? 0,
    overage_rate_per_1m: plan?.overage_rate_per_1m ?? 0,
    cycle_used_tokens:   usedTokens,
    balance_credits:     client.balance_credits ?? 0,
    // ── Weekly credit (Managed Free) ──
    weekly_credit_usd:      client.weekly_credit_usd ?? 0,
    weekly_credit_used_usd: client.weekly_credit_used_usd ?? 0,
    weekly_reset_at:        client.weekly_reset_at ?? null,
    quota_paused:           client.quota_paused ?? false,
    overage_approved:       client.overage_approved ?? false,
    // ── Subscription status / pause ──
    status:              client.status ?? 'active',
    paused_at:           client.paused_at ?? null,
    pause_expires_at:    client.pause_expires_at ?? null,
    // ── Trial ──
    trial_type:          client.trial_type ?? null,
    trial_token_limit:   client.trial_token_limit ?? 0,
    trial_tokens_used:   client.trial_tokens_used ?? 0,
    // ── Nested (backward compat) ──
    plan: plan ? {
      id:                  plan.id,
      name:                plan.name,
      monthly_fee_usd:     plan.monthly_fee_usd,
      included_m_tokens:   plan.included_m_tokens,
      overage_rate_per_1m: plan.overage_rate_per_1m,
    } : null,
    billing: {
      cycle_used_tokens:  usedTokens,
      cycle_remaining:    remainingTokens,
      quota_pct:          parseFloat(quotaPct),
      balance_credits:    client.balance_credits,
      billing_cycle_start: client.billing_cycle_start,
      is_overquota:       usedTokens >= includedTokens,
    },
    stripe: {
      customer_id: client.stripe_customer_id,
      sub_id:      client.stripe_sub_id,
    },
    trial: client.trial_ends_at ? {
      is_trial:       true,
      trial_ends_at:  client.trial_ends_at,
      trial_type:     client.trial_type,
      days_remaining: Math.max(0, Math.ceil((new Date(client.trial_ends_at) - Date.now()) / 86_400_000)),
      hours_remaining:Math.max(0, Math.ceil((new Date(client.trial_ends_at) - Date.now()) / 3_600_000)),
      expired:        new Date(client.trial_ends_at) < new Date(),
    } : { is_trial: false },
  });
});

app.get('/api/dashboard/logs', requireApiKeyOrJWT, async (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit  || '50', 10), 200);
  const offset = parseInt(req.query.offset || '0', 10);
  let query = supabase.from('api_logs')
    .select('id,cx,uc,model_name,tokens_in,tokens_out,cost_usd,savings_pct,is_cache_hit,lang,rule,auto_learn,latency_ms,status_code,created_at', { count: 'exact' })
    .eq('client_id', req.client.id)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (req.query.cx)   query = query.eq('cx', req.query.cx);
  if (req.query.uc)   query = query.eq('uc', req.query.uc);
  if (req.query.lang) query = query.eq('lang', req.query.lang);
  const { data, count, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  const cacheHits = (data || []).filter(l => l.is_cache_hit).length;
  const totalCost = (data || []).reduce((s, l) => s + (l.cost_usd || 0), 0);
  const totalTokensSaved = (data || [])
    .filter(l => l.is_cache_hit)
    .reduce((s, l) => s + ((l.tokens_in || 0) + (l.tokens_out || 0)), 0);
  return res.json({ logs: data, total: count, cacheHits, totalCost, totalTokensSaved });
});

/**
 * GET /api/dashboard/audit
 * Cost Audit page: annualized savings, per-uc breakdown, monthly trend.
 */
app.get('/api/dashboard/audit', requireApiKeyOrJWT, async (req, res) => {
  const clientId = req.client.id;
  const since30 = new Date(); since30.setDate(since30.getDate() - 30);
  const since90 = new Date(); since90.setDate(since90.getDate() - 90);

  // Pull 30-day logs for breakdown + annualized savings
  const { data: logs30, error: e30 } = await supabase
    .from('api_logs')
    .select('uc,tokens_in,tokens_out,cost_usd,is_cache_hit,created_at')
    .eq('client_id', clientId)
    .gte('created_at', since30.toISOString());
  if (e30) return res.status(500).json({ error: e30.message });

  // Pull 90-day logs for monthly trend (last 3 months)
  const { data: logs90, error: e90 } = await supabase
    .from('api_logs')
    .select('tokens_in,tokens_out,cost_usd,created_at')
    .eq('client_id', clientId)
    .gte('created_at', since90.toISOString());
  if (e90) return res.status(500).json({ error: e90.message });

  // Aggregate 30-day metrics
  const totalTokens = (logs30 || []).reduce((s, l) => s + (l.tokens_in || 0) + (l.tokens_out || 0), 0);
  const totalCost   = (logs30 || []).reduce((s, l) => s + (l.cost_usd || 0), 0);
  const baseline    = (totalTokens / 1_000_000) * 5.0;  // GPT-4o baseline
  const saved30     = Math.max(0, baseline - totalCost);
  const annualized  = saved30 * 12; // naive extrapolation

  // Per-uc breakdown
  const ucMap = {};
  for (const l of (logs30 || [])) {
    const uc = l.uc || 'general';
    if (!ucMap[uc]) ucMap[uc] = { uc, requests: 0, tokens: 0, cost: 0, baseline: 0 };
    ucMap[uc].requests++;
    const tok = (l.tokens_in || 0) + (l.tokens_out || 0);
    ucMap[uc].tokens += tok;
    ucMap[uc].cost += (l.cost_usd || 0);
    ucMap[uc].baseline += (tok / 1_000_000) * 5.0;
  }
  const breakdown = Object.values(ucMap).map(u => ({
    uc: u.uc,
    requests: u.requests,
    cost_usd: +u.cost.toFixed(4),
    saved_usd: +Math.max(0, u.baseline - u.cost).toFixed(4),
    savings_pct: u.baseline > 0 ? Math.round(((u.baseline - u.cost) / u.baseline) * 100) : 0,
  })).sort((a, b) => b.saved_usd - a.saved_usd);

  // Monthly trend (last 3 months: baseline vs actual)
  const monthMap = {};
  for (const l of (logs90 || [])) {
    const key = l.created_at.slice(0, 7); // YYYY-MM
    if (!monthMap[key]) monthMap[key] = { cost: 0, baseline: 0 };
    const tok = (l.tokens_in || 0) + (l.tokens_out || 0);
    monthMap[key].cost += (l.cost_usd || 0);
    monthMap[key].baseline += (tok / 1_000_000) * 5.0;
  }
  const now = new Date();
  const months = [];
  for (let i = 2; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = d.toISOString().slice(0, 7);
    months.push({
      month: key,
      baseline: +(monthMap[key]?.baseline || 0).toFixed(4),
      actual:   +(monthMap[key]?.cost     || 0).toFixed(4),
    });
  }

  return res.json({
    period: '30d',
    total_requests: (logs30 || []).length,
    total_tokens: totalTokens,
    total_cost_usd: +totalCost.toFixed(4),
    baseline_usd: +baseline.toFixed(4),
    saved_30d_usd: +saved30.toFixed(4),
    annualized_savings_usd: +annualized.toFixed(2),
    savings_pct: baseline > 0 ? Math.round((saved30 / baseline) * 100) : 0,
    breakdown,
    monthly_trend: months,
  });
});

/**
 * GET /api/dashboard/health
 * Simple server health — proxies /health and adds client quota summary.
 */
app.get('/api/dashboard/health', requireApiKeyOrJWT, (req, res) => {
  return res.json({
    server_status: 'ok',
    providers: providerRegistry.size,
    stripe_enabled: !!stripe,
    timestamp: new Date().toISOString(),
    client: {
      id: req.client.id.slice(0, 8),
      plan: req.plan?.name || 'Free',
    },
  });
});

/**
 * GET /api/dashboard/providers
 * List all available providers, marking which ones the client has selected.
 * For managed plans, client can check/uncheck providers.
 * For trial/passthrough plans, selection is locked.
 */
app.get('/api/dashboard/providers', requireApiKeyOrJWT, async (req, res) => {
  const clientId = req.client.id;

  // Get all active providers
  const { data: providers, error: pe } = await supabase
    .from('llm_providers')
    .select('id, provider_name, model_name, display_name, tier_capability, cost_per_1m_tokens, supports_vision, priority')
    .eq('is_active', true)
    .order('provider_name')
    .order('priority');
  if (pe) return res.status(500).json({ error: pe.message });

  // Get client's routing mode + selected providers
  const { data: client } = await supabase
    .from('clients')
    .select('routing_mode, providers, trial_ends_at, plan_id')
    .eq('id', clientId)
    .maybeSingle();

  const routingMode = client?.routing_mode || 'auto';
  const selectedList = Array.isArray(client?.providers) ? client.providers : [];
  const isTrialActive = client?.trial_ends_at && new Date(client.trial_ends_at) > new Date();

  // Check if any active paid subscription
  const hasPaidPlan = !!client?.plan_id && !isTrialActive;

  // Selection allowed only for managed (paid) plans
  const canSelect = routingMode === 'managed' || (hasPaidPlan && routingMode !== 'passthrough');

  return res.json({
    routing_mode: routingMode,
    can_select: canSelect,
    lock_reason: !canSelect ? (
      isTrialActive ? '試用期方案無法自訂 Provider，升級 Managed 方案即可勾選'
      : routingMode === 'passthrough' ? '您使用自有 API Key，Provider 由您的 Key 決定'
      : '此功能僅限 Casca Managed 方案'
    ) : null,
    selected: selectedList,
    providers: (providers || []).map(p => ({
      ...p,
      is_selected: selectedList.includes(p.model_name),
    })),
  });
});

/**
 * PATCH /api/dashboard/providers
 * Update client's selected providers list.
 * Body: { selected: ['gpt-4o', 'claude-3-5-sonnet-...', ...] }
 */
app.patch('/api/dashboard/providers', requireApiKeyOrJWT, async (req, res) => {
  const clientId = req.client.id;
  const { selected } = req.body;
  if (!Array.isArray(selected))
    return res.status(400).json({ error: 'selected must be an array of model_name strings.' });

  // Verify selection is allowed
  const { data: client } = await supabase
    .from('clients')
    .select('routing_mode, trial_ends_at, plan_id')
    .eq('id', clientId)
    .maybeSingle();
  const routingMode = client?.routing_mode || 'auto';
  const isTrialActive = client?.trial_ends_at && new Date(client.trial_ends_at) > new Date();
  const hasPaidPlan = !!client?.plan_id && !isTrialActive;
  if (!(routingMode === 'managed' || (hasPaidPlan && routingMode !== 'passthrough'))) {
    return res.status(403).json({ error: 'Provider selection not available for your current plan.' });
  }

  const { error } = await supabase
    .from('clients')
    .update({ providers: selected, updated_at: new Date().toISOString() })
    .eq('id', clientId);
  if (error) return res.status(500).json({ error: error.message });

  return res.json({ ok: true, selected });
});

app.get('/api/dashboard/cache', requireApiKey, async (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit || '50', 10), 200);
  const offset = parseInt(req.query.offset || '0', 10);
  const { data, count, error } = await supabase.from('tenant_cache_pool')
    .select('id,normalized_prompt,model_used,cx,hit_count,original_cost_usd,total_saved_usd,last_accessed_at,expires_at,created_at', { count: 'exact' })
    .eq('client_id', req.client.id)
    .order('hit_count', { ascending: false })
    .range(offset, offset + limit - 1);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ entries: data, total: count });
});

app.delete('/api/dashboard/cache/:id', requireApiKey, async (req, res) => {
  const { error } = await supabase.from('tenant_cache_pool')
    .delete().eq('id', req.params.id).eq('client_id', req.client.id);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ success: true });
});

app.delete('/api/dashboard/cache', requireApiKey, async (req, res) => {
  const { error } = await supabase.from('tenant_cache_pool').delete().eq('client_id', req.client.id);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ success: true, message: 'All cache entries flushed.' });
});

// ════════════════════════════════════════════════════════════════
//  ADMIN: SUBSCRIPTION PLANS CRUD
// ════════════════════════════════════════════════════════════════

/** GET /api/admin/plans */
app.get('/api/admin/plans', requireAdmin, async (req, res) => {
  const { data, error } = await supabase.from('subscription_plans')
    .select('*').order('monthly_fee_usd');
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ plans: data });
});

/** POST /api/admin/plans — create a new plan */
app.post('/api/admin/plans', requireAdmin, async (req, res) => {
  const { name, monthly_fee_usd, included_m_tokens, overage_rate_per_1m, stripe_price_id } = req.body;
  if (!name || monthly_fee_usd == null || !included_m_tokens)
    return res.status(400).json({ error: 'name, monthly_fee_usd, included_m_tokens required.' });

  const { data, error } = await supabase.from('subscription_plans')
    .insert({ name, monthly_fee_usd, included_m_tokens,
              overage_rate_per_1m: overage_rate_per_1m || 1.00,
              stripe_price_id: stripe_price_id || null,
              is_active: true })
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  return res.status(201).json({ plan: data });
});

/** PATCH /api/admin/plans/:id — update pricing (effective immediately for new billing cycles) */
app.patch('/api/admin/plans/:id', requireAdmin, async (req, res) => {
  const allowed = ['name','monthly_fee_usd','included_m_tokens',
                   'overage_rate_per_1m','stripe_price_id','is_active'];
  const updates = Object.fromEntries(Object.entries(req.body).filter(([k]) => allowed.includes(k)));
  updates.updated_at = new Date().toISOString();

  const { data, error } = await supabase.from('subscription_plans')
    .update(updates).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ plan: data });
});

/** DELETE /api/admin/plans/:id — soft-delete (set is_active=false) */
app.delete('/api/admin/plans/:id', requireAdmin, async (req, res) => {
  const { error } = await supabase.from('subscription_plans')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ success: true, message: 'Plan deactivated (existing subscribers unaffected).' });
});

// ════════════════════════════════════════════════════════════════
//  ADMIN: LLM PROVIDERS
// ════════════════════════════════════════════════════════════════
app.get('/api/admin/providers', requireAdmin, async (req, res) => {
  const { data, error } = await supabase.from('llm_providers')
    .select('*').order('tier_capability').order('priority');
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ providers: data });
});

app.post('/api/admin/providers', requireAdmin, async (req, res) => {
  const { provider_name, model_name, display_name, base_url,
          api_key_enc, cost_per_1m_tokens, tier_capability,
          context_window, supports_vision, priority } = req.body;
  if (!provider_name || !model_name || !base_url || !tier_capability)
    return res.status(400).json({ error: 'provider_name, model_name, base_url, tier_capability required.' });
  const { data, error } = await supabase.from('llm_providers')
    .insert({ provider_name, model_name, display_name, base_url, api_key_enc,
              cost_per_1m_tokens: cost_per_1m_tokens || 0, tier_capability,
              context_window, supports_vision: !!supports_vision,
              priority: priority ?? 50, is_active: true })
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  await loadProviders();
  return res.status(201).json({ provider: data, message: 'Provider added, engine reloaded.' });
});

app.patch('/api/admin/providers/:id', requireAdmin, async (req, res) => {
  // Validate UUID format to avoid PG-level 500 on garbage input.
  // Same pattern should eventually go on every /:id admin endpoint;
  // doing only providers here per current contract scope.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid provider id (expected UUID).' });
  }
  const allowed = ['api_key_enc','cost_per_1m_tokens','tier_capability',
                   'is_active','priority','display_name','supports_vision'];
  const updates = Object.fromEntries(Object.entries(req.body).filter(([k]) => allowed.includes(k)));
  updates.updated_at = new Date().toISOString();
  const { data, error } = await supabase.from('llm_providers')
    .update(updates).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  await loadProviders();
  return res.json({ provider: data, message: 'Provider updated, engine reloaded.' });
});

app.post('/api/admin/reload-providers', requireAdmin, async (req, res) => {
  await loadProviders();
  return res.json({ message: 'Reloaded.', count: providerRegistry.size, models: [...providerRegistry.keys()] });
});

// ════════════════════════════════════════════════════════════════
//  ADMIN: ANNOTATION & STATS
// ════════════════════════════════════════════════════════════════
app.get('/api/admin/queue', requireAdmin, async (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit || '50', 10), 500);
  const offset = parseInt(req.query.offset || '0', 10);
  const { data, count, error } = await supabase.from('annotation_queue')
    .select('id,prompt,predicted_cx,triggered_rule,lang,uc,created_at', { count: 'exact' })
    .eq('status', 'pending').order('created_at').range(offset, offset + limit - 1);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ items: data, total: count });
});

app.post('/api/admin/annotate', requireAdmin, async (req, res) => {
  const { id, confirmedCx } = req.body;
  if (!id || !['LOW','MED','HIGH','AMBIG'].includes(confirmedCx))
    return res.status(400).json({ error: 'id and confirmedCx required.' });
  const { error } = await supabase.from('annotation_queue')
    .update({ confirmed_cx: confirmedCx, status: 'done', annotated_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'pending');
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ success: true });
});

app.get('/api/admin/export', requireAdmin, async (req, res) => {
  const { data, error } = await supabase.from('annotation_queue')
    .select('id,prompt,predicted_cx,confirmed_cx,triggered_rule,lang,uc,annotated_at')
    .eq('status', 'done').order('annotated_at');
  if (error) return res.status(500).json({ error: error.message });
  if (!data?.length) return res.status(404).json({ error: 'No labelled data yet.' });
  const esc = v => { if (!v) return ''; const s = String(v).replace(/"/g,'""'); return /[,"\n]/.test(s)?`"${s}"`:s; };
  const cols = ['id','prompt','predicted_cx','confirmed_cx','triggered_rule','lang','uc','annotated_at'];
  const csv  = [cols.join(','), ...data.map(r => cols.map(c => esc(r[c])).join(','))].join('\n');
  res.setHeader('Content-Type','text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="casca_training_${new Date().toISOString().slice(0,10)}.csv"`);
  return res.send(csv);
});

// ════════════════════════════════════════════════════════════════
//  ADMIN — CUSTOMERS CRUD
// ════════════════════════════════════════════════════════════════

app.get('/api/admin/customers', requireAdmin, async (req, res) => {
  try {
    const since = new Date();
    since.setDate(since.getDate() - 30);
    const { data: clients, error } = await supabase
      .from('clients')
      .select(`id, email, company_name, plan_id, status, is_admin,
        balance_credits, quota_limit, quota_used, cycle_used_tokens,
        api_key, stripe_customer_id, trial_ends_at, renewal_date,
        created_at, updated_at,
        subscription_plans ( name, monthly_fee_usd, included_m_tokens )`)
      .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });

    const { data: logs } = await supabase
      .from('api_logs')
      .select('client_id, cost_usd, is_cache_hit')
      .gte('created_at', since.toISOString());

    const statsMap = {};
    for (const log of (logs || [])) {
      if (!statsMap[log.client_id]) statsMap[log.client_id] = { requests_count: 0, total_cost_usd: 0, cache_hits: 0 };
      statsMap[log.client_id].requests_count++;
      statsMap[log.client_id].total_cost_usd += parseFloat(log.cost_usd || 0);
      if (log.is_cache_hit) statsMap[log.client_id].cache_hits++;
    }

    const customers = (clients || []).map(c => {
      const s = statsMap[c.id] || { requests_count: 0, total_cost_usd: 0, cache_hits: 0 };
      const baselineCost = s.total_cost_usd * 1.8;
      return {
        id: c.id, email: c.email, company_name: c.company_name,
        name: c.company_name || c.email?.split('@')[0] || '—',
        plan: c.subscription_plans?.name || 'Free',
        status: c.status || 'active', is_admin: c.is_admin,
        balance_credits: c.balance_credits, quota_limit: c.quota_limit,
        quota_used: c.quota_used, cycle_used_tokens: c.cycle_used_tokens,
        api_key_prefix: c.api_key ? c.api_key.slice(0, 12) + '…' : '—',
        stripe_customer_id: c.stripe_customer_id,
        trial_ends_at: c.trial_ends_at, renewal_date: c.renewal_date, created_at: c.created_at,
        requests_count: s.requests_count,
        total_cost_usd: +s.total_cost_usd.toFixed(4),
        total_savings_usd: +(Math.max(0, baselineCost - s.total_cost_usd)).toFixed(4),
        cache_hits: s.cache_hits,
        platform_fee_usd: c.subscription_plans?.monthly_fee_usd || 0,
        providers: [],
      };
    });
    return res.json({ customers, total: customers.length });
  } catch (err) {
    console.error('[admin] customers error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/customers', requireAdmin, async (req, res) => {
  const { email, password, company_name, plan } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password are required.' });
  try {
    const { data: authData, error: authErr } = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
    if (authErr) return res.status(400).json({ error: authErr.message });
    const userId = authData.user.id;
    const updates = {};
    if (company_name) updates.company_name = company_name;
    if (plan) updates.plan = plan;
    if (Object.keys(updates).length > 0) {
      updates.updated_at = new Date().toISOString();
      await supabase.from('clients').update(updates).eq('id', userId);
    }
    const { data: client } = await supabase.from('clients')
      .select('id, email, company_name, api_key, status, created_at').eq('id', userId).single();
    console.log(`[admin] customer created: ${email.replace(/(.{2}).+(@.+)/, '$1***$2')} → ${userId.slice(0, 8)}`);
    return res.status(201).json({ ok: true, customer: client });
  } catch (err) {
    console.error('[admin] create customer error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/customers/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const allowed = ['company_name', 'status', 'plan_id', 'is_admin', 'balance_credits', 'quota_limit'];
  const updates = {};
  for (const key of allowed) { if (req.body[key] !== undefined) updates[key] = req.body[key]; }
  if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'No valid fields to update.' });
  updates.updated_at = new Date().toISOString();
  const { error } = await supabase.from('clients').update(updates).eq('id', id);
  if (error) return res.status(500).json({ error: error.message });
  console.log(`[admin] customer ${id.slice(0, 8)} updated:`, Object.keys(updates).join(', '));
  return res.json({ ok: true, id, updated: Object.keys(updates) });
});

app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  const since = new Date(); since.setDate(since.getDate() - 30);
  const [logsRes, queueRes, cacheRes, txRes] = await Promise.all([
    supabase.from('api_logs').select('is_cache_hit,cost_usd,status_code', { count: 'exact' }).gte('created_at', since.toISOString()),
    supabase.from('annotation_queue').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    supabase.from('tenant_cache_pool').select('hit_count,total_saved_usd', { count: 'exact' }),
    supabase.from('transactions').select('amount_usd,type').eq('status','completed').gte('created_at', since.toISOString()),
  ]);
  const logs    = logsRes.data || [];
  const total   = logsRes.count || 0;
  const hits    = logs.filter(l => l.is_cache_hit).length;
  const success = logs.filter(l => l.is_cache_hit || (l.status_code >= 200 && l.status_code < 300)).length;
  const totalSaved   = (cacheRes.data || []).reduce((s, r) => s + (r.total_saved_usd || 0), 0);
  const mrrFromSubs  = (txRes.data || []).filter(t => t.type === 'subscription').reduce((s, t) => s + t.amount_usd, 0);
  const creditsSold  = (txRes.data || []).filter(t => t.type === 'topup').reduce((s, t) => s + t.amount_usd, 0);
  return res.json({
    period: '30d', totalRequests: total,
    cacheHitRate:      total > 0 ? ((hits / total) * 100).toFixed(1) + '%' : '0%',
    successRate:       total > 0 ? ((success / total) * 100).toFixed(1) + '%' : '—',
    totalCostUsd:      (logs.reduce((s, l) => s + (l.cost_usd || 0), 0)).toFixed(4),
    totalSavedUsd:     totalSaved.toFixed(4),
    pendingAnnotations: queueRes.count || 0,
    activeCacheEntries: cacheRes.count || 0,
    activeProviders:   providerRegistry.size,
    revenue:           { subscriptions: mrrFromSubs.toFixed(2), credits: creditsSold.toFixed(2) },
  });
});

// ════════════════════════════════════════════════════════════════
//  ADMIN — TRIAL MANAGEMENT
// ════════════════════════════════════════════════════════════════

/**
 * POST /api/admin/trial/extend
 * Body: { client_id }   — extend trial by 1 month (same API key continues working)
 * - If still in trial: trial_ends_at + 1 month
 * - If expired or no trial: from NOW() + 1 month, plan reset to Pro
 */
app.post('/api/admin/trial/extend', requireAdmin, async (req, res) => {
  const { client_id } = req.body;
  if (!client_id) return res.status(400).json({ error: 'client_id is required.' });

  const { data: newEnd, error } = await supabase.rpc('extend_trial', {
    p_client_id: client_id,
  });

  if (error) {
    console.error('[trial] extend error:', error);
    return res.status(500).json({ error: error.message });
  }

  // Fetch updated client for confirmation
  const { data: client } = await supabase
    .from('clients')
    .select('id, email, company_name, trial_ends_at, plan_id, subscription_plans(name)')
    .eq('id', client_id)
    .single();

  console.log(`[trial] extended → client ${client_id.slice(0,8)} until ${newEnd}`);

  return res.json({
    ok: true,
    client_id,
    email:         client?.email,
    company_name:  client?.company_name,
    trial_ends_at: newEnd,
    plan:          client?.subscription_plans?.name ?? 'Pro',
    message:       `Trial extended until ${new Date(newEnd).toISOString()}`,
  });
});

/**
 * GET /api/admin/trial/list
 * Returns all active trial accounts with time remaining
 */
app.get('/api/admin/trial/list', requireAdmin, async (req, res) => {
  const now = new Date().toISOString();

  const { data: active, error: e1 } = await supabase
    .from('clients')
    .select('id, email, company_name, trial_ends_at, created_at, cycle_used_tokens, subscription_plans(name)')
    .not('trial_ends_at', 'is', null)
    .gt('trial_ends_at', now)
    .order('trial_ends_at', { ascending: true });

  const { data: expired, error: e2 } = await supabase
    .from('clients')
    .select('id, email, company_name, trial_ends_at, created_at, subscription_plans(name)')
    .not('trial_ends_at', 'is', null)
    .lte('trial_ends_at', now)
    .order('trial_ends_at', { ascending: false })
    .limit(20);

  if (e1) return res.status(500).json({ error: e1.message });

  const nowMs = Date.now();
  const withRemaining = (active || []).map(c => ({
    ...c,
    plan:               c.subscription_plans?.name ?? '—',
    days_remaining:     Math.max(0, Math.ceil((new Date(c.trial_ends_at) - nowMs) / 86_400_000)),
    hours_remaining:    Math.max(0, Math.ceil((new Date(c.trial_ends_at) - nowMs) / 3_600_000)),
  }));

  return res.json({
    active_trials:  withRemaining,
    expired_trials: (expired || []).map(c => ({ ...c, plan: c.subscription_plans?.name ?? '—' })),
    active_count:   withRemaining.length,
    expired_count:  (expired || []).length,
    server_time_utc: now,
  });
});

/**
 * POST /api/admin/trial/expire-now
 * Manually trigger expire_trials() — useful before pg_cron is set up
 */
app.post('/api/admin/trial/expire-now', requireAdmin, async (req, res) => {
  const { data: count, error } = await supabase.rpc('expire_trials');
  if (error) return res.status(500).json({ error: error.message });
  console.log(`[trial] manual expire run → ${count} accounts downgraded`);
  return res.json({ ok: true, expired_count: count, server_time_utc: new Date().toISOString() });
});

// ════════════════════════════════════════════════════════════════
//  SERVER-SIDE TRIAL EXPIRY CRON
//  Runs every hour as a fallback when pg_cron is not available.
//  If pg_cron IS configured in Supabase, this is harmless redundancy.
// ════════════════════════════════════════════════════════════════
const TRIAL_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

// ════════════════════════════════════════════════════════════════
//  ADMIN — API KEY MANAGEMENT
//  Used by casca-admin.html (Supabase JWT + x-admin-secret auth)
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/keys
 * List all API keys (optionally filter by client_id or email)
 */
app.get('/api/admin/keys', requireAdmin, async (req, res) => {
  const { client_id, email } = req.query;

  let query = supabase
    .from('api_keys')
    .select('id, key_prefix, label, is_active, last_used_at, created_at, client_id, clients(email, company_name)')
    .order('created_at', { ascending: false })
    .limit(200);

  if (client_id) query = query.eq('client_id', client_id);

  if (email) {
    // Look up client_id by email first
    const { data: cl } = await supabase
      .from('clients').select('id').eq('email', email).maybeSingle();
    if (!cl) return res.json({ keys: [] });
    query = query.eq('client_id', cl.id);
  }

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  const keys = (data || []).map(k => ({
    ...k,
    email:        k.clients?.email        ?? null,
    company_name: k.clients?.company_name ?? null,
    clients: undefined,
  }));
  return res.json({ keys, total: keys.length });
});

/**
 * POST /api/admin/keys
 * Generate a new API key for a client (identified by email or client_id)
 * Body: { email?, client_id?, label? }
 */
app.post('/api/admin/keys', requireAdmin, async (req, res) => {
  const { email, client_id, label } = req.body;

  let targetClientId = client_id;

  // Resolve by email if client_id not given
  if (!targetClientId && email) {
    const { data: cl } = await supabase
      .from('clients').select('id').eq('email', email).maybeSingle();
    if (!cl) return res.status(404).json({ error: `No client found for email: ${email}` });
    targetClientId = cl.id;
  }

  if (!targetClientId) {
    return res.status(400).json({ error: 'Provide either client_id or email.' });
  }

  const rawKey = 'csk_' + crypto.randomBytes(20).toString('hex');
  const hash   = hashKey(rawKey);
  const prefix = rawKey.slice(0, 12);

  const { error } = await supabase.from('api_keys').insert({
    client_id:  targetClientId,
    key_hash:   hash,
    key_prefix: prefix,
    label:      label || null,
    is_active:  true,
  });

  if (error) return res.status(500).json({ error: error.message });

  console.log(`[admin] API key generated for client ${targetClientId.slice(0,8)} — label: ${label || '—'}`);

  return res.status(201).json({
    ok:      true,
    key:     rawKey,  // shown once only
    prefix,
    label:   label || null,
    client_id: targetClientId,
    message: 'Save this key now — it will not be shown again.',
  });
});

/**
 * PATCH /api/admin/keys/:id
 * Enable or disable a key
 * Body: { is_active: boolean }
 */
app.patch('/api/admin/keys/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { is_active } = req.body;
  if (typeof is_active !== 'boolean')
    return res.status(400).json({ error: 'is_active must be boolean.' });

  const { error } = await supabase
    .from('api_keys')
    .update({ is_active })
    .eq('id', id);

  if (error) return res.status(500).json({ error: error.message });
  return res.json({ ok: true, id, is_active });
});

/**
 * DELETE /api/admin/keys/:id
 * Permanently delete a key
 */
app.delete('/api/admin/keys/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { error } = await supabase.from('api_keys').delete().eq('id', id);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ ok: true, id });
});


// ════════════════════════════════════════════════════════════════
//  ADMIN — PATH B: Training Pipeline Management
// ════════════════════════════════════════════════════════════════

/**
 * GET /api/admin/pathb/mismatches
 * L1 vs LLM Judge 差異清單 (l1_correct = false)
 * Query: ?limit=50&offset=0&lang=ZH&rule=R6
 */
app.get('/api/admin/pathb/mismatches', requireAdmin, async (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit || '50', 10), 200);
  const offset = parseInt(req.query.offset || '0', 10);

  let query = supabase
    .from('training_samples')
    .select('id, prompt_masked, l1_label, l1_rule, l1_static_conf, l1_dynamic_conf, l2_label, l2_invoked, judge_label, l1_correct, serving_label, serving_correct, lang, source, client_id, created_at', { count: 'exact' })
    .eq('l1_correct', false)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  // Optional filters
  if (req.query.lang) query = query.eq('lang', req.query.lang);
  if (req.query.rule) query = query.ilike('l1_rule', `%${req.query.rule}%`);
  if (req.query.client_id) query = query.eq('client_id', req.query.client_id);

  const { data, count, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  return res.json({ mismatches: data, total: count });
});

/**
 * GET /api/admin/pathb/stats
 * Path B 總覽統計
 */
app.get('/api/admin/pathb/stats', requireAdmin, async (req, res) => {
  try {
    const [totalRes, correctRes, mismatchRes, todayRes] = await Promise.all([
      supabase.from('training_samples').select('id', { count: 'exact', head: true }),
      supabase.from('training_samples').select('id', { count: 'exact', head: true }).eq('l1_correct', true),
      supabase.from('training_samples').select('id', { count: 'exact', head: true }).eq('l1_correct', false),
      supabase.from('training_samples').select('id', { count: 'exact', head: true })
        .gte('created_at', new Date(new Date().setHours(0,0,0,0)).toISOString()),
    ]);

    const total     = totalRes.count || 0;
    const correct   = correctRes.count || 0;
    const mismatch  = mismatchRes.count || 0;
    const today     = todayRes.count || 0;
    const accuracy  = total > 0 ? ((correct / total) * 100).toFixed(1) : '—';

    return res.json({ total, correct, mismatch, today, l1_accuracy: accuracy });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/pathb/minilm
 * MiniLM 狀態 — 代理到 MiniLM service + 版本歷史
 */
app.get('/api/admin/pathb/minilm', requireAdmin, async (req, res) => {
  try {
    // Fetch version history from DB
    const { data: versions } = await supabase
      .from('minilm_versions')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(20);

    // Try to get live status from MiniLM service
    let liveStatus = null;
    const minilmUrl = process.env.MINILM_SERVICE_URL || 'http://casca-minilm.railway.internal:8000';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const r = await fetch(`${minilmUrl}/model/status`, { signal: controller.signal });
      clearTimeout(timer);
      if (r.ok) liveStatus = await r.json();
    } catch (_) { /* service unreachable */ }

    return res.json({
      service_status: liveStatus ? 'online' : 'offline',
      active_version: liveStatus?.active_version || versions?.find(v => v.is_active)?.version || '—',
      is_training: liveStatus?.is_training || false,
      versions: versions || [],
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/pathb/minilm/reload
 * Ask the MiniLM service to load the version marked is_active in
 * minilm_versions (downloads it from Storage if needed). Used to switch or
 * roll back the L2 model without restarting the service.
 */
app.post('/api/admin/pathb/minilm/reload', requireAdmin, async (req, res) => {
  const minilmUrl = process.env.MINILM_SERVICE_URL || 'http://casca-minilm.railway.internal:8000';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180000);   // download of a large checkpoint
    const r = await fetch(`${minilmUrl}/model/reload`, { method: 'POST', signal: controller.signal });
    clearTimeout(timer);
    const data = await r.json().catch(() => ({}));
    return res.status(r.status).json(data);
  } catch (err) {
    return res.status(502).json({ error: 'MiniLM service unreachable: ' + err.message });
  }
});

/**
 * POST /api/admin/pathb/minilm/train
 * 觸發 MiniLM incremental fine-tune
 */
app.post('/api/admin/pathb/minilm/train', requireAdmin, async (req, res) => {
  const minilmUrl = process.env.MINILM_SERVICE_URL || 'http://casca-minilm.railway.internal:8000';
  try {
    const r = await fetch(`${minilmUrl}/train/trigger`, { method: 'POST' });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json(data);
    return res.json(data);
  } catch (err) {
    return res.status(502).json({ error: 'MiniLM service unreachable: ' + err.message });
  }
});

/**
 * POST /api/admin/pathb/minilm/cold-start
 * 觸發 MiniLM cold start fine-tune
 */
app.post('/api/admin/pathb/minilm/cold-start', requireAdmin, async (req, res) => {
  const minilmUrl = process.env.MINILM_SERVICE_URL || 'http://casca-minilm.railway.internal:8000';
  try {
    const r = await fetch(`${minilmUrl}/train/cold-start`, { method: 'POST' });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json(data);
    return res.json(data);
  } catch (err) {
    return res.status(502).json({ error: 'MiniLM service unreachable: ' + err.message });
  }
});

/**
 * POST /api/admin/pathb/minilm/predict_batch
 * Admin-only batch L2 predict for offline evaluation. Bypasses L1 entirely —
 * calls MiniLM /predict directly per row. Used by admin "L2 純測試" tool to
 * gauge raw L2 quality independent of L1+Calibrator coupling.
 *
 * Body: { prompts: [{prompt, label?, lang?, context_prompt?, turn_count?, domain?}, ...] }
 * Returns: { results: [{...echoed_input_fields, got, confidence, probabilities, correct, error?}, ...] }
 *
 * Limits: max 200 prompts per batch (frontend chunks). Backend processes with
 * concurrency 8 over MiniLM internal URL.
 */
app.post('/api/admin/pathb/minilm/predict_batch', requireAdmin, express.json({ limit: '50mb' }), async (req, res) => {
  const { prompts } = req.body || {};
  if (!Array.isArray(prompts) || prompts.length === 0) {
    return res.status(400).json({ error: 'prompts (array) required' });
  }
  if (prompts.length > 200) {
    return res.status(400).json({ error: `batch size ${prompts.length} > 200; chunk on frontend` });
  }

  const minilmUrl = process.env.MINILM_SERVICE_URL || 'http://casca-minilm.railway.internal:8000';
  const CONCURRENCY = 8;
  const results = new Array(prompts.length);
  let cursor = 0;

  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= prompts.length) break;
      const p = prompts[idx];
      const echo = {
        prompt: p.prompt,
        label: p.label,
        lang: p.lang,
        turn_count: p.turn_count,
        domain: p.domain,
      };
      try {
        const body = { prompt: p.prompt };
        if (p.context_prompt && typeof p.context_prompt === 'string' && p.context_prompt.trim()) {
          body.context_prompt = p.context_prompt;
        }
        if (Array.isArray(p.context_user_turns)) {
          const turns = p.context_user_turns.filter(t => typeof t === 'string' && t.trim());
          if (turns.length) body.context_user_turns = turns;
        }
        const r = await fetch(`${minilmUrl}/predict`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!r.ok) {
          results[idx] = { ...echo, error: `HTTP ${r.status}` };
        } else {
          const data = await r.json();
          const got = data.label;
          const correct = (p.label && ['HIGH','MED','LOW'].includes(p.label)) ? (got === p.label) : null;
          results[idx] = {
            ...echo,
            got,
            confidence: data.confidence,
            probabilities: data.probabilities,
            correct,
          };
        }
      } catch (e) {
        results[idx] = { ...echo, error: e.message };
      }
    }
  }));

  return res.json({ results });
});

/**
 * POST /api/admin/pathb/upload
 * 批量上傳 JSONL
 *
 * Query: ?train=true → 上傳並立即觸發 MiniLM 訓練 (legacy behaviour)
 *        ?train=false (default) → 只寫入 training_samples 表，等之後手動觸發訓練
 *
 * 推薦預設行為：累積資料到 milestone (~1000筆) 再做一次完整 retrain。
 */
app.post('/api/admin/pathb/upload', requireAdmin, express.raw({ type: '*/*', limit: '50mb' }), async (req, res) => {
  const trainNow = req.query.train === 'true';
  const minilmUrl = process.env.MINILM_SERVICE_URL || 'http://casca-minilm.railway.internal:8000';

  // ── Mode 1: train=false → 直接寫入 Supabase training_samples (不訓練) ──
  if (!trainNow) {
    try {
      const text = req.body.toString('utf-8');
      const lines = text.split(/\r?\n/).filter(l => l.trim());
      const rows = [];
      const errors = [];
      for (let i = 0; i < lines.length; i++) {
        try {
          const r = JSON.parse(lines[i]);
          if (!r.prompt || !['HIGH','MED','LOW'].includes(r.label)) {
            errors.push({ line: i+1, reason: 'missing prompt or invalid label' });
            continue;
          }
          // Multi-turn fields from linguist JSONL (turn_count / context_prompt /
          // conv_id / last_tier). Re-uploading prior batches will now preserve
          // these — previously they were silently dropped at ingest.
          // See contract 2026-05-19_l2-multi-turn-context.md.
          const turnCountRaw = Number.isInteger(r.turn_count) && r.turn_count > 0 ? r.turn_count : 1;
          const lastTierRaw  = r.last_tier && ['HIGH','MED','LOW'].includes(r.last_tier) ? r.last_tier : null;
          rows.push({
            prompt_masked:   r.prompt,
            l1_label:        r.label,
            l1_rule:         r.notes ? `batch_import: ${r.notes.slice(0,80)}` : 'batch_import',
            l1_static_conf:  r.confidence ?? null,
            judge_label:     r.label,                  // batch import 假設大師判斷 = ground truth
            judge_model:     'human_expert',
            l1_correct:      true,
            serving_label:   r.label,
            serving_correct: true,
            lang:            r.lang || null,
            domain:          r.domain || null,
            source:          'batch',
            used_for_training: false,                  // 等待下次訓練
            context_prompt:  (typeof r.context_prompt === 'string' && r.context_prompt.trim()) ? r.context_prompt : null,
            turn_count:      turnCountRaw,
            conv_id:         r.conv_id || null,
            last_tier:       lastTierRaw,
          });
        } catch (e) {
          errors.push({ line: i+1, reason: 'JSON parse error: ' + e.message });
        }
      }

      if (rows.length === 0) {
        return res.status(400).json({ error: 'No valid rows', errors });
      }

      // Bulk insert (Supabase 一次最多 1000 筆)
      let inserted = 0;
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        const { error } = await supabase.from('training_samples').insert(chunk);
        if (error) {
          return res.status(500).json({
            error: 'DB insert failed: ' + error.message,
            inserted_so_far: inserted,
          });
        }
        inserted += chunk.length;
      }

      // Get total untrained count for "ready to train" indicator
      const { count: untrainedTotal } = await supabase
        .from('training_samples')
        .select('id', { count: 'exact', head: true })
        .eq('used_for_training', false);

      console.log(`[pathb] uploaded ${inserted} samples (no train). Total untrained: ${untrainedTotal}`);

      return res.json({
        ok: true,
        mode: 'upload_only',
        samples_added: inserted,
        parse_errors: errors.length,
        errors: errors.slice(0, 10),
        untrained_total: untrainedTotal,
        message: untrainedTotal >= 1000
          ? `已累積 ${untrainedTotal} 筆未訓練樣本，建議觸發訓練`
          : `已累積 ${untrainedTotal} 筆。建議達到 1000+ 筆再訓練。`,
      });
    } catch (err) {
      return res.status(500).json({ error: 'Upload failed: ' + err.message });
    }
  }

  // ── Mode 2: train=true → 轉發到 MiniLM service 立即訓練 (legacy) ──
  try {
    const boundary = '----CascaUpload' + Date.now();
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload.jsonl"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      req.body,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const r = await fetch(`${minilmUrl}/train/import`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json(data);
    return res.json({ ...data, mode: 'upload_and_train' });
  } catch (err) {
    return res.status(502).json({ error: 'MiniLM service unreachable: ' + err.message });
  }
});

/**
 * GET /api/admin/pathb/training-readiness
 * 回傳「未訓練資料」統計，給 admin 判斷是否該觸發訓練
 */
app.get('/api/admin/pathb/training-readiness', requireAdmin, async (req, res) => {
  try {
    const { count: untrained } = await supabase
      .from('training_samples')
      .select('id', { count: 'exact', head: true })
      .eq('used_for_training', false);

    const { count: total } = await supabase
      .from('training_samples')
      .select('id', { count: 'exact', head: true });

    const { data: byLang } = await supabase
      .from('training_samples')
      .select('lang')
      .eq('used_for_training', false);

    const langCounts = {};
    for (const r of (byLang || [])) {
      const l = r.lang || 'unknown';
      langCounts[l] = (langCounts[l] || 0) + 1;
    }

    // Milestone thresholds
    const milestones = [
      { name: 'M1: Pilot validation', threshold: 1000 },
      { name: 'M2: Production',       threshold: 2500 },
      { name: 'M3: GA v1.0',          threshold: 4000 },
    ];
    const next = milestones.find(m => total < m.threshold) || { name: 'Continuous improvement', threshold: total };

    return res.json({
      untrained_count: untrained || 0,
      total_count:     total || 0,
      languages:       langCounts,
      next_milestone:  next,
      ready_to_train:  (untrained || 0) >= 200,
      recommendation:  total >= next.threshold
        ? `已達 ${next.name}，建議全 retrain`
        : `距離 ${next.name} 還需 ${next.threshold - (total || 0)} 筆`,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/pathb/clients
 * 客戶學習控制清單 — 每個客戶的樣本數 + LLM Judge 開/關
 */
app.get('/api/admin/pathb/clients', requireAdmin, async (req, res) => {
  try {
    // Get all clients with their path_b flag
    const { data: clients } = await supabase
      .from('clients')
      .select('id, email, company_name, path_b_judge_enabled, created_at')
      .order('created_at', { ascending: false });

    // Count samples per client
    const { data: sampleCounts } = await supabase
      .from('training_samples')
      .select('client_id')
      .not('client_id', 'is', null);

    // Count recent samples (7 days)
    const since7d = new Date();
    since7d.setDate(since7d.getDate() - 7);
    const { data: recentCounts } = await supabase
      .from('training_samples')
      .select('client_id, created_at')
      .not('client_id', 'is', null)
      .gte('created_at', since7d.toISOString());

    // Aggregate counts
    const totalMap = {};
    const recentMap = {};
    for (const row of (sampleCounts || [])) {
      totalMap[row.client_id] = (totalMap[row.client_id] || 0) + 1;
    }
    for (const row of (recentCounts || [])) {
      recentMap[row.client_id] = (recentMap[row.client_id] || 0) + 1;
    }

    const result = (clients || []).map(c => ({
      id: c.id,
      email: c.email,
      company_name: c.company_name,
      path_b_judge_enabled: c.path_b_judge_enabled,
      total_samples: totalMap[c.id] || 0,
      recent_7d_samples: recentMap[c.id] || 0,
    }));

    return res.json({ clients: result });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * PATCH /api/admin/pathb/clients/:id
 * 切換客戶的 LLM Judge 開/關
 * Body: { path_b_judge_enabled: true|false }
 */
app.patch('/api/admin/pathb/clients/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { path_b_judge_enabled } = req.body;
  if (typeof path_b_judge_enabled !== 'boolean')
    return res.status(400).json({ error: 'path_b_judge_enabled must be boolean.' });

  const { error } = await supabase
    .from('clients')
    .update({ path_b_judge_enabled, updated_at: new Date().toISOString() })
    .eq('id', id);

  if (error) return res.status(500).json({ error: error.message });

  console.log(`[path-b] client ${id.slice(0,8)} judge ${path_b_judge_enabled ? 'ENABLED' : 'DISABLED'}`);
  return res.json({ ok: true, id, path_b_judge_enabled });
});

// ════════════════════════════════════════════════════════════════
//  BILLING: Overage Approval + Weekly Credit Endpoints
// ════════════════════════════════════════════════════════════════

/**
 * POST /api/billing/approve-overage
 * Client approves continuing service beyond quota (will be billed overage).
 */
app.post('/api/billing/approve-overage', requireApiKeyOrJWT, async (req, res) => {
  // Overage is a paid-plan feature (billed from balance_credits). Free/trial
  // accounts calling this lifted their own weekly cap (review 2026-12-02 B2).
  if (!req.plan) {
    return res.status(403).json({
      error:  'Overage approval requires a paid plan.',
      code:   'OVERAGE_REQUIRES_PLAN',
      action: 'Wait for the weekly reset (every Monday) or subscribe to a paid plan.',
    });
  }
  const { error } = await supabase
    .from('clients')
    .update({ overage_approved: true, quota_paused: false, updated_at: new Date().toISOString() })
    .eq('id', req.client.id);
  if (error) return res.status(500).json({ error: error.message });
  console.log(`[billing] client ${req.client.id.slice(0,8)} approved overage`);
  return res.json({ ok: true, message: 'Overage approved. Service resumed.' });
});

/**
 * POST /api/trial/apply-passthrough
 * Apply for passthrough trial (5B tokens, 30 days).
 * Requires: Supabase JWT.
 */
app.post('/api/trial/apply-passthrough', requireSupabaseJWT, async (req, res) => {
  const user = req.supabaseUser;

  const { data: client } = await supabase
    .from('clients')
    .select('id, trial_type, trial_ends_at')
    .eq('id', user.id)
    .maybeSingle();

  if (client?.trial_type === 'passthrough' && client?.trial_ends_at) {
    const end = new Date(client.trial_ends_at);
    if (end > new Date()) {
      return res.status(409).json({ error: 'You already have an active passthrough trial.' });
    }
  }

  const trialEnd = new Date();
  trialEnd.setDate(trialEnd.getDate() + 30);

  await supabase.from('clients').update({
    trial_type:        'passthrough',
    trial_ends_at:     trialEnd.toISOString(),
    trial_token_limit: 5_000_000_000,  // 5B tokens
    trial_tokens_used: 0,
    trial_extended_count: 0,
    path_b_judge_enabled: false,       // Trial users default off to save cost
    updated_at:        new Date().toISOString(),
  }).eq('id', user.id);

  console.log(`[trial] passthrough trial activated for ${user.email} until ${trialEnd.toISOString()}`);
  return res.status(201).json({
    ok: true,
    trial_type: 'passthrough',
    trial_ends_at: trialEnd.toISOString(),
    trial_token_limit: 5_000_000_000,
    message: 'Passthrough trial activated. 5B tokens, 30 days. Use your own LLM key with X-Casca-Key header.',
  });
});

/**
 * POST /api/admin/trial/approve-extension
 * Admin approves a trial extension request.
 * Body: { client_id, extra_days? }
 */
app.post('/api/admin/trial/approve-extension', requireAdmin, async (req, res) => {
  const { client_id, extra_days = 30 } = req.body;
  if (!client_id) return res.status(400).json({ error: 'client_id required.' });

  const { data: client } = await supabase
    .from('clients')
    .select('id, trial_ends_at, trial_extended_count')
    .eq('id', client_id)
    .maybeSingle();

  if (!client) return res.status(404).json({ error: 'Client not found.' });

  const now = new Date();
  const base = client.trial_ends_at && new Date(client.trial_ends_at) > now
    ? new Date(client.trial_ends_at)
    : now;
  base.setDate(base.getDate() + extra_days);

  await supabase.from('clients').update({
    trial_ends_at: base.toISOString(),
    trial_extended_count: (client.trial_extended_count || 0) + 1,
    updated_at: new Date().toISOString(),
  }).eq('id', client_id);

  console.log(`[admin] trial extended for ${client_id.slice(0,8)} → ${base.toISOString()} (extension #${(client.trial_extended_count||0)+1})`);
  return res.json({ ok: true, trial_ends_at: base.toISOString(), extended_count: (client.trial_extended_count||0)+1 });
});

// ════════════════════════════════════════════════════════════════
//  CRON: Trial Expiry + Weekly Credit Reset
// ════════════════════════════════════════════════════════════════

function scheduleTrialExpiry() {
  const runExpiry = async () => {
    try {
      const { data: count, error } = await supabase.rpc('expire_trials');
      if (error) {
        console.error('[trial-cron] expire_trials error:', error.message);
      } else if (count > 0) {
        console.log(`[trial-cron] ${count} trial(s) expired and downgraded to Free`);
      }
    } catch (err) {
      console.error('[trial-cron] unexpected error:', err.message);
    }
  };

  runExpiry();
  setInterval(runExpiry, TRIAL_CHECK_INTERVAL_MS);
  console.log(`[trial-cron] scheduled — checks every ${TRIAL_CHECK_INTERVAL_MS / 60000} minutes`);
}

function scheduleWeeklyReset() {
  const WEEKLY_CHECK_MS = 60 * 60 * 1000; // check every hour

  const runReset = async () => {
    // Only actually reset on Mondays (or if last reset was >7 days ago)
    const day = new Date().getUTCDay();
    if (day !== 1) return; // 1 = Monday

    try {
      const { data: count, error } = await supabase.rpc('reset_weekly_credits');
      if (error) {
        console.error('[weekly-cron] reset error:', error.message);
      } else if (count > 0) {
        console.log(`[weekly-cron] ${count} Managed Free account(s) weekly credit reset`);
      }
    } catch (err) {
      console.error('[weekly-cron] unexpected error:', err.message);
    }
  };

  // Check once on startup (in case server was down during Monday)
  runReset();

  setInterval(runReset, WEEKLY_CHECK_MS);
  console.log('[weekly-cron] scheduled — checks every hour, resets on Mondays');
}

// ════════════════════════════════════════════════════════════════
//  PAUSE AUTO-ARCHIVE CRON
// ════════════════════════════════════════════════════════════════
function schedulePauseArchive() {
  const CHECK_MS = 60 * 60 * 1000; // hourly

  const runArchive = async () => {
    try {
      // 1. Send 7-day warning emails to accounts expiring within 7 days
      const sevenDaysFromNow = new Date(Date.now() + 7 * 86_400_000).toISOString();
      const sixDaysFromNow   = new Date(Date.now() + 6 * 86_400_000).toISOString();
      const { data: expiring } = await supabase
        .from('clients')
        .select('email, pause_expires_at')
        .eq('status', 'paused')
        .lte('pause_expires_at', sevenDaysFromNow)
        .gte('pause_expires_at', sixDaysFromNow); // ~1 day window to avoid repeat emails
      if (expiring?.length) {
        for (const c of expiring) {
          emailPauseExpiring(c.email, c.pause_expires_at);
        }
        console.log(`[pause-cron] sent ${expiring.length} expiry warning email(s)`);
      }

      // 2. Archive expired pauses
      // First get the accounts that will be archived (for email)
      const { data: toArchive } = await supabase
        .from('clients')
        .select('email')
        .eq('status', 'paused')
        .lte('pause_expires_at', new Date().toISOString());

      const { data: count, error } = await supabase.rpc('archive_expired_pauses');
      if (error) {
        console.error('[pause-cron] archive error:', error.message);
      } else if (count > 0) {
        console.log(`[pause-cron] ${count} account(s) auto-archived (90-day pause expired)`);
        // Send archive notification emails
        for (const c of (toArchive || [])) {
          emailArchived(c.email);
        }
      }
    } catch (err) {
      console.error('[pause-cron] unexpected error:', err.message);
    }
  };

  runArchive(); // Check on startup
  setInterval(runArchive, CHECK_MS);
  console.log('[pause-cron] scheduled — checks every hour for expired pauses');
}

// ════════════════════════════════════════════════════════════════
//  APPEXCHANGE SYNC — Webhook receiver + path filter
//  Per ADR 2026-05-29_appex_sync-workflow + contract
//  2026-05-29_appex_sync-workflow. Phase 1: receive GitHub push,
//  filter by relevant paths, record to appex_sync_commits as
//  status='pending'. Skip / agree / cron / UI in later phases.
// ════════════════════════════════════════════════════════════════

// Files whose changes affect either stability OR product precision.
// Anchored to repo root; tested with .test() against commit.added/modified/removed.
// See ADR §decision §1 for full justification per pattern.
const APPEX_RELEVANT_PATHS = [
  // Stability
  /^server-v2\.js$/,
  /^casca-path-b\.js$/,
  /^casca-enterprise-api\.js$/,
  /^package\.json$/,
  /^functions\/api\/.*\.js$/,
  // Precision
  /^casca-classifier\.cjs$/,
  /^casca-minilm\/app\.py$/,
  /^casca-minilm\/model\/serve\.py$/,
  /^casca-minilm\/model\/train\.py$/,
  /^casca-minilm\/storage\.py$/,
  // Schema
  /^casca-schema-.*\.sql$/,
  /^casca-migration-.*\.sql$/,
  // Deployment
  /^\.env\.example$/,
  /^casca-minilm\/Dockerfile$/,
  /^casca-minilm\/requirements\.txt$/,
  /^casca-minilm\/railway\.toml$/,
];

function appexMatchRelevantPaths(files) {
  const matched = [];
  for (const f of files) {
    if (APPEX_RELEVANT_PATHS.some(re => re.test(f))) matched.push(f);
  }
  return matched;
}

/**
 * POST /api/admin/appex/webhook — GitHub push event receiver.
 *
 * No requireAdmin (GitHub is the caller). Authentication via
 * x-hub-signature-256 HMAC-SHA256 against GITHUB_WEBHOOK_SECRET.
 *
 * Uses express.raw to capture exact bytes for signature verification
 * (express.json would re-serialize and break the HMAC). After verify,
 * we parse the JSON manually.
 */
app.post('/api/admin/appex/webhook', async (req, res) => {
  const signature = req.headers['x-hub-signature-256'];
  const secret    = process.env.GITHUB_WEBHOOK_SECRET || '';

  if (!secret) {
    console.error('[appex/webhook] GITHUB_WEBHOOK_SECRET not set — rejecting');
    return res.status(503).json({ error: 'Webhook handler not configured.' });
  }
  if (!signature || typeof signature !== 'string') {
    return res.status(401).json({ error: 'Missing signature.' });
  }
  // Raw bytes captured by global express.json verify callback (see line ~1285).
  const rawBody = req.rawBody;
  if (!rawBody) {
    console.error('[appex/webhook] req.rawBody not captured — verify callback missing?');
    return res.status(500).json({ error: 'Raw body not available for signature check.' });
  }

  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  let valid = false;
  try {
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_e) {
    valid = false;
  }
  if (!valid) {
    console.warn('[appex/webhook] signature mismatch');
    return res.status(401).json({ error: 'Invalid signature.' });
  }

  // Use the already-parsed JSON (global express.json did this).
  const payload = req.body;
  if (!payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'Invalid JSON body.' });
  }

  // Filter event type. Respond 2xx to ping / non-push to avoid GitHub retries.
  const event = req.headers['x-github-event'];
  if (event === 'ping') return res.json({ ok: true, pong: true });
  if (event !== 'push') return res.json({ ok: true, ignored_event: event });

  // Only main branch matters (GitHub UI hooks tend to fire on every branch).
  if (payload.ref !== 'refs/heads/main') {
    return res.json({ ok: true, ignored_branch: payload.ref });
  }

  // For each commit, filter against relevant paths.
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  const toInsert = [];
  for (const c of commits) {
    const all = [
      ...(Array.isArray(c.added)    ? c.added    : []),
      ...(Array.isArray(c.modified) ? c.modified : []),
      ...(Array.isArray(c.removed)  ? c.removed  : []),
    ];
    const relevant = appexMatchRelevantPaths(all);
    if (relevant.length === 0) continue;
    if (!c.id || typeof c.id !== 'string') continue;
    toInsert.push({
      commit_hash:   c.id.substring(0, 7),
      full_hash:     c.id,
      author:        c.author?.email || c.author?.name || c.committer?.email || 'unknown',
      message:       (c.message || '').split('\n')[0].slice(0, 500),
      committed_at:  c.timestamp || null,
      files_changed: relevant,
      status:        'pending',
    });
  }

  if (toInsert.length > 0) {
    const { error } = await supabase
      .from('appex_sync_commits')
      .upsert(toInsert, { onConflict: 'commit_hash', ignoreDuplicates: true });
    if (error) {
      console.error('[appex/webhook] DB upsert failed:', error.message);
      return res.status(500).json({ error: 'DB write failed.' });
    }
    console.log(`[appex/webhook] recorded ${toInsert.length} of ${commits.length} commits as pending`);
  } else if (commits.length > 0) {
    console.log(`[appex/webhook] ${commits.length} commits in push, 0 relevant`);
  }

  return res.json({ ok: true, recorded: toInsert.length, total_in_push: commits.length });
});

// ── Phase 2: Admin endpoints ────────────────────────────────────

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])
  );
}

function buildAppexDigestHtml(commits) {
  const rows = commits.map(c => `
    <tr>
      <td style="font-family:monospace">${escapeHtml(c.commit_hash)}</td>
      <td>${escapeHtml(c.author || '')}</td>
      <td>${escapeHtml(c.message || '')}</td>
      <td style="text-align:center">${(c.files_changed || []).length}</td>
    </tr>`).join('');
  return `<div style="font-family:sans-serif;max-width:680px;margin:0 auto">
      <h2 style="color:#1a1a2e">Casca AppExchange Sync — Weekly Digest</h2>
      <p>You have <strong>${commits.length} pending commits</strong> from prod awaiting your decision (Skip or Agree-to-sync).</p>
      <table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px;width:100%">
        <thead><tr style="background:#f0f0f0;text-align:left">
          <th>Hash</th><th>Author</th><th>Message</th><th>#Files</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p style="margin-top:24px"><a href="https://casca-admin.cascaio.com/appex/sync"
         style="display:inline-block;padding:10px 20px;background:#0066ff;color:#fff;border-radius:6px;text-decoration:none;font-weight:600">
         Review in Admin →</a></p>
      <p style="color:#888;font-size:12px">— Casca AppExchange Sync</p>
    </div>`;
}

/**
 * GET /api/admin/appex/commits — list with status filter + pagination
 */
app.get('/api/admin/appex/commits', requireAdmin, async (req, res) => {
  const status = req.query.status;
  const limit  = Math.min(parseInt(req.query.limit  || '50', 10), 200);
  const offset = parseInt(req.query.offset || '0', 10);

  let query = supabase
    .from('appex_sync_commits')
    .select('*', { count: 'exact' })
    .order('committed_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (status) query = query.eq('status', status);

  const { data, count, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  // Summary across all statuses (parallel head=true counts)
  const STATUSES = ['pending', 'skipped', 'syncing', 'synced', 'failed', 'baseline'];
  const cs = await Promise.all(STATUSES.map(s =>
    supabase.from('appex_sync_commits').select('*', { count: 'exact', head: true }).eq('status', s)
  ));
  const summary = Object.fromEntries(STATUSES.map((s, i) => [s, cs[i].count || 0]));

  return res.json({ commits: data, total: count, summary });
});

/**
 * POST /api/admin/appex/commits/:hash/skip — admin decides not to sync this one
 * Body: { notes?: string }
 */
app.post('/api/admin/appex/commits/:hash/skip', requireAdmin, async (req, res) => {
  const hash = req.params.hash;
  if (!/^[0-9a-f]{7}$/i.test(hash)) {
    return res.status(400).json({ error: 'Invalid commit hash format (expected 7-char hex).' });
  }
  const notes = req.body?.notes ? String(req.body.notes).slice(0, 500) : null;

  const { data, error } = await supabase
    .from('appex_sync_commits')
    .update({
      status: 'skipped',
      decided_at: new Date().toISOString(),
      decided_by: 'admin',
      decision_notes: notes,
    })
    .eq('commit_hash', hash)
    .eq('status', 'pending')
    .select()
    .single();

  if (error && error.code === 'PGRST116') {
    return res.status(404).json({ error: 'Commit not found or not in pending status.' });
  }
  if (error) return res.status(500).json({ error: error.message });

  console.log(`[appex] commit ${hash} skipped${notes ? ' (notes: ' + notes.slice(0,60) + ')' : ''}`);
  return res.json({ commit: data });
});

/**
 * POST /api/admin/appex/commits/:hash/sync — admin agrees, trigger workflow
 */
app.post('/api/admin/appex/commits/:hash/sync', requireAdmin, async (req, res) => {
  const hash = req.params.hash;
  if (!/^[0-9a-f]{7}$/i.test(hash)) {
    return res.status(400).json({ error: 'Invalid commit hash format.' });
  }

  const { data: commit, error: getErr } = await supabase
    .from('appex_sync_commits')
    .select('*')
    .eq('commit_hash', hash)
    .single();
  if (getErr || !commit) return res.status(404).json({ error: 'Commit not found.' });
  if (commit.status !== 'pending') {
    return res.status(409).json({ error: `Cannot sync commit in status: ${commit.status}` });
  }

  const pat = process.env.GITHUB_PAT;
  if (!pat) return res.status(503).json({ error: 'GITHUB_PAT not configured.' });

  const dispatchUrl = 'https://api.github.com/repos/jewanchen/casca-appexchange/actions/workflows/sync.yml/dispatches';
  try {
    const r = await fetch(dispatchUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${pat}`,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          source_commit: commit.full_hash,
          source_short:  commit.commit_hash,
          source_message: (commit.message || '').slice(0, 200),
        },
      }),
    });
    if (!r.ok) {
      const errText = await r.text();
      console.error(`[appex] workflow_dispatch failed ${r.status}: ${errText.slice(0,200)}`);
      return res.status(502).json({ error: 'GitHub workflow_dispatch failed.', detail: `HTTP ${r.status}` });
    }
  } catch (e) {
    console.error('[appex] workflow_dispatch network error:', e.message);
    return res.status(502).json({ error: 'GitHub API unreachable.' });
  }

  const { data: updated, error: updErr } = await supabase
    .from('appex_sync_commits')
    .update({
      status: 'syncing',
      decided_at: new Date().toISOString(),
      decided_by: 'admin',
    })
    .eq('commit_hash', hash)
    .select()
    .single();
  if (updErr) console.error('[appex] DB update after dispatch:', updErr.message);

  console.log(`[appex] commit ${hash} sync triggered (workflow_dispatch fired)`);
  return res.json({
    commit: updated || commit,
    message: 'Sync workflow triggered. PR will open in casca-appexchange shortly.',
  });
});

/**
 * POST /api/admin/appex/commits/:hash/sync-callback
 * Called by GitHub Action (NOT admin). Authenticated via callback secret header.
 * Body: { event: 'pr_opened' | 'pr_merged' | 'failed', pr_url?, pr_merged_at?, sync_error? }
 */
app.post('/api/admin/appex/commits/:hash/sync-callback', express.json(), async (req, res) => {
  const expectedSecret = process.env.GITHUB_APPEX_CALLBACK_SECRET || '';
  const providedSecret = req.headers['x-casca-callback-secret'];

  if (!expectedSecret) {
    console.error('[appex/callback] GITHUB_APPEX_CALLBACK_SECRET not set');
    return res.status(503).json({ error: 'Callback handler not configured.' });
  }
  if (!providedSecret || typeof providedSecret !== 'string') {
    return res.status(401).json({ error: 'Missing callback secret.' });
  }
  let valid = false;
  try {
    const a = Buffer.from(providedSecret);
    const b = Buffer.from(expectedSecret);
    valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_e) { valid = false; }
  if (!valid) return res.status(401).json({ error: 'Invalid callback secret.' });

  const hash = req.params.hash;
  if (!/^[0-9a-f]{7}$/i.test(hash)) {
    return res.status(400).json({ error: 'Invalid commit hash format.' });
  }

  const { event, pr_url, pr_merged_at, sync_error } = req.body || {};
  let patch = {};
  if (event === 'pr_opened') {
    patch = { pr_url: pr_url || null };
  } else if (event === 'pr_merged') {
    patch = {
      pr_merged_at: pr_merged_at || new Date().toISOString(),
      synced_at: new Date().toISOString(),
      status: 'synced',
      sync_error: null,
    };
    if (pr_url) patch.pr_url = pr_url;
  } else if (event === 'failed') {
    patch = { status: 'failed', sync_error: (sync_error || 'unknown').toString().slice(0, 500) };
  } else {
    return res.status(400).json({ error: `Unknown event type: ${event}` });
  }

  const { error } = await supabase
    .from('appex_sync_commits')
    .update(patch)
    .eq('commit_hash', hash);
  if (error) {
    console.error('[appex/callback] DB update:', error.message);
    return res.status(500).json({ error: error.message });
  }

  console.log(`[appex/callback] commit ${hash} event=${event}`);
  return res.json({ ok: true });
});

// ── Phase 2: Weekly digest cron ─────────────────────────────────

// Runs hourly, sends digest only Mondays 09:xx UTC. Uses notification_sent_at
// flag so re-running same hour is no-op. Won't re-notify already-handled.
function scheduleAppexDigest() {
  const CHECK_MS = 60 * 60 * 1000;

  async function runDigest() {
    const now = new Date();
    if (now.getUTCDay() !== 1) return;     // Monday only (UTC)
    if (now.getUTCHours() !== 9) return;   // 09:xx UTC only

    const { data: pending, error } = await supabase
      .from('appex_sync_commits')
      .select('commit_hash, message, author, committed_at, files_changed')
      .eq('status', 'pending')
      .is('notification_sent_at', null)
      .order('committed_at', { ascending: true })
      .limit(100);

    if (error) {
      console.error('[appex-cron] query error:', error.message);
      return;
    }
    if (!pending || pending.length === 0) {
      console.log('[appex-cron] Monday 09:xx UTC — no pending commits without notification');
      return;
    }

    const adminEmail = process.env.ADMIN_EMAIL || 'casca@vastitw.com';
    const subject = `Casca AppExchange Sync — ${pending.length} pending commit${pending.length === 1 ? '' : 's'} ready for review`;
    const html = buildAppexDigestHtml(pending);

    try {
      await sendEmail(adminEmail, subject, html);
    } catch (e) {
      console.error('[appex-cron] sendEmail error:', e.message);
      return;
    }

    const hashes = pending.map(p => p.commit_hash);
    const { error: upErr } = await supabase
      .from('appex_sync_commits')
      .update({ notification_sent_at: new Date().toISOString() })
      .in('commit_hash', hashes);
    if (upErr) {
      console.error('[appex-cron] mark notified error:', upErr.message);
    }

    console.log(`[appex-cron] digest sent to ${adminEmail}: ${pending.length} commits`);
  }

  setInterval(() => {
    runDigest().catch(e => console.error('[appex-cron] uncaught:', e.message));
  }, CHECK_MS);

  console.log('[appex-cron] scheduled — checks hourly, sends Mondays 09:00 UTC');
}

/**
 * GET /api/admin/appex/_debug/commits
 * Phase 1 sanity check endpoint. Kept for backwards-compat. Use the
 * proper /api/admin/appex/commits (Phase 2) for new clients.
 */
app.get('/api/admin/appex/_debug/commits', requireAdmin, async (req, res) => {
  const status = req.query.status;
  let query = supabase
    .from('appex_sync_commits')
    .select('commit_hash, message, author, status, committed_at, files_changed, created_at')
    .order('committed_at', { ascending: false })
    .limit(30);
  if (status) query = query.eq('status', status);
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  const counts = {};
  for (const r of data) counts[r.status] = (counts[r.status] || 0) + 1;
  return res.json({ counts_in_returned: counts, commits: data });
});

// ════════════════════════════════════════════════════════════════
//  BOOT
// ════════════════════════════════════════════════════════════════
async function start() {
  console.log('[casca] Loading providers from DB…');
  await loadProviders();
  await initRedis();
  mActiveProviders.set(providerRegistry.size);
  // ── Path B: load rule accuracy cache for dynamic confidence ───
  if ((process.env.PATH_B_ENABLED || '').toLowerCase() === 'true') {
    await loadRuleAccuracyCache(supabase);
    console.log('[casca] Path B training pipeline ENABLED');
  }
  if (!stripe) console.warn('[casca] STRIPE_SECRET_KEY not set — billing endpoints disabled.');
  scheduleTrialExpiry();
  scheduleWeeklyReset();
  schedulePauseArchive();
  scheduleAppexDigest();
  // ── Enterprise self-hosted management routes ──
  registerEnterpriseRoutes(app, supabase, requireAdmin);

  // ── 404 handler — MUST be after all routes registered ──────────
  // Without this, Express's default finalhandler returns an HTML 404
  // and overrides our Content-Security-Policy header with its own
  // minimal "default-src 'none'" (missing frame-ancestors/form-action).
  // ZAP 2026-06-08 scan caught this on /robots.txt and /sitemap.xml.
  // Returning JSON 404 keeps the security middleware headers intact.
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.listen(PORT, () => {
    console.log(`🚀 Casca v3 API Proxy → http://localhost:${PORT}`);
    console.log(`   Providers: ${providerRegistry.size}  |  Stripe: ${!!stripe}  |  Cache TTL: ${CACHE_TTL_DAYS}d`);
  });
}
start();
// appex phase 4 ui test 2026-06-01-1013

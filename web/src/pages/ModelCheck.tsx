import { useState } from "react";
import { useApi, type CalibrationBin } from "../api";
import { Calibration } from "../charts/Calibration";
import { EffectBars, type EffectRow } from "../charts/EffectBars";
import { LossLines } from "../charts/LossLines";
import { Loading, ViewToggle } from "../components/ui";
import { date, int, pct } from "../format";

interface Scores { log_loss: number; brier: number; accuracy: number; auc: number }
interface Delta { delta_log_loss: number; ci_low: number; ci_high: number }
interface Ablation extends Delta {
  group: string; label: string; factors: string[];
  share_of_gain: number | null; share_ci_low: number | null; share_ci_high: number | null;
}
interface MinuteEval {
  minute: number; n_train: number; n_test: number;
  models: Record<string, Scores>; ablation: Ablation[];
  beyond_souls: Delta; new_info?: Delta;
  calibration: CalibrationBin[]; ece: number;
  calibration_unified?: CalibrationBin[]; ece_unified?: number;
  unified_vs_full?: Delta;
}
interface ModelInfo { iterations: number; train_matches: number; features: string[]; overall: Scores }
interface Segment extends Scores { id: string; label: string; matches: number; ece: number }
interface QueueModel {
  queue: string; label: string; matches: number; shared_log_loss: number; own_log_loss: number;
  own_vs_shared: Delta; own_rank_log_loss?: number; rank_vs_own?: Delta;
}
interface EveryMinute {
  matches: number;
  minutes: (Scores & { minute: number; n: number; snapshot: boolean; ece: number })[];
  between_snapshots: (Delta & {
    from: number; to: number; rows: number; every_minute_log_loss: number; snapshot_only_log_loss: number;
    every_minute_ece: number; snapshot_only_ece: number;
  })[];
}
interface SplitEval {
  label: string; train_days: number | null; test_day: string | null;
  matches_train: number; matches_test: number; minutes: MinuteEval[];
  unified?: ModelInfo; live?: ModelInfo;
  ranked_model?: { matches: number; shared: Scores; own: Scores; own_vs_shared: Delta; used: boolean };
  segment_models?: { id: string; label: string; train_matches: number; matches: number; skipped?: boolean;
    shared?: Scores; own?: Scores; own_vs_shared?: Delta; used?: boolean }[];
  segments?: Segment[]; queue_models?: QueueModel[]; every_minute?: EveryMinute | null;
  previous_model?: PreviousModel;
}
// The model the last run saved, scored on this run's test day before being replaced
interface PreviousModel {
  train_first_day: string | null; held_out_day: string; patch: string | null;
  overall: Scores & { ece: number }; new_overall?: Scores & { ece: number };
  minutes: (Scores & { minute: number; ece: number })[];
  new_vs_previous?: Delta;
}

// What changed in patches the model was retrained for (dates as in data/patches.json)
const PATCH_NOTES: Record<string, string> = {
  "2026-11-26": "Valve's 26 Nov 2026 update moved part of every hero's base health into boons and changed hundreds " +
    "of numbers; follow-ups on 27, 29 and 30 Nov raised base gun damage and health, added extra respawn time for " +
    "the richer team and changed the Mid-Boss.",
};
interface EvalResponse {
  generated_at: string; source: string; days: number; first_day: string; last_day: string;
  latest_patch?: string | null;
  splits: Record<string, SplitEval>;
}

const f3 = (v: number) => v.toFixed(3);
const f4 = (v: number) => v.toFixed(4);
const ci = (d: Delta) => `${f4(d.ci_low)} to ${f4(d.ci_high)}`;
// a difference is "clear" when its 95% CI excludes zero
const verdict = (d: Delta, better: string, worse: string) =>
  d.ci_low > 0 ? better : d.ci_high < 0 ? worse : "no clear difference";
const dayBefore = (iso: string) => new Date(Date.parse(iso) - 86_400_000).toISOString().slice(0, 10);

export function ModelCheck() {
  const { data, error, loading } = useApi<EvalResponse>("model-eval");
  const splitIds = Object.keys(data?.splits ?? {});
  const [splitId, setSplitId] = useState("time");
  const sp = data?.splits[splitId] ?? data?.splits[splitIds[0]];
  const [minute, setMinute] = useState(15);
  const [view, setView] = useState<"chart" | "table">("chart");
  const cur = sp?.minutes.find((m) => m.minute === minute) ?? sp?.minutes[0];
  const gain = cur ? cur.models.coin.log_loss - cur.models.full.log_loss : 0;
  const hasUni = !!cur?.models.unified;
  const hasBase = !!cur?.models.base;
  const hasLive = !!cur?.models.live;
  const main = cur ? (cur.models.unified ?? cur.models.full) : null;      // headline model
  const uvf = cur?.unified_vs_full;
  const mins = sp?.minutes ?? [];
  const em = sp?.every_minute;
  const emLast = Math.max(45, ...(em?.between_snapshots ?? []).map((b) => b.to));     // 45 before 2026-11-16, then 60
  const emAll = em?.between_snapshots.find((b) => b.from === 1 && b.to === emLast);

  const ablRows: EffectRow[] = (cur?.ablation ?? [])
    .slice().sort((a, b) => (b.share_of_gain ?? 0) - (a.share_of_gain ?? 0))
    .map((a) => ({
      id: a.group, label: a.label,
      value: a.share_of_gain != null ? a.share_of_gain * 100 : null,
      lo: a.share_ci_low != null ? a.share_ci_low * 100 : null,
      hi: a.share_ci_high != null ? a.share_ci_high * 100 : null,
      tooltip: [
        `${pct(a.share_of_gain ?? 0)} of the gain lost`,
        `without ${a.factors.length} factors: log loss +${f4(a.delta_log_loss)} (95% CI ${f4(a.ci_low)} to ${f4(a.ci_high)})`,
      ],
    }));

  return (
    <>
      <h1>Model check</h1>
      <p className="lede">
        How well the team prediction from “What wins games” really predicts winners, measured only on matches the
        model never saw. Every later improvement, and the win-probability graph, will be judged against these numbers.
      </p>
      {data?.source === "demo" && (
        <p className="note banner"><span aria-hidden>⚠</span><span><b>Demo data.</b> Run <code>python -m pipeline.evaluate --days 10</code> for real matches.</span></p>
      )}
      {error && <p className="error">{error}</p>}
      <div className="filters">
        <div className="filter">
          <label id="split-label">Test matches</label>
          <div className="seg" role="group" aria-labelledby="split-label">
            {splitIds.map((id) => (
              <button key={id} aria-pressed={sp === data?.splits[id]} onClick={() => setSplitId(id)}>
                {data!.splits[id].label}
              </button>
            ))}
          </div>
        </div>
        <div className="filter">
          <label id="ev-minute-label">Game minute</label>
          <div className="seg" role="group" aria-labelledby="ev-minute-label">
            {mins.map((m) => (
              <button key={m.minute} aria-pressed={cur?.minute === m.minute} onClick={() => setMinute(m.minute)}>{m.minute}</button>
            ))}
          </div>
        </div>
        {sp && (
          <div className="sample">
            <b className="num">{int(sp.matches_train)}</b> training · <b className="num">{int(sp.matches_test)}</b> test matches
            <br />
            {sp.test_day ? `trained on ${sp.train_days} days, tested on ${sp.test_day}` : `${data?.first_day} – ${data?.last_day}, mixed`}
            {data?.latest_patch && <> · patch {data.latest_patch}</>}
          </div>
        )}
      </div>

      <Loading loading={loading}>
        {cur && (
          <div className="tiles">
            <Tile label={`Picks the winner at minute ${cur.minute}`} value={pct(main!.accuracy)}
                  sub={hasBase ? `before the new factors ${pct(cur.models.base.accuracy)} · souls only ${pct(cur.models.souls_only.accuracy)}`
                               : `souls lead alone: ${pct(cur.models.souls_only.accuracy)} · coin flip 50%`} />
            <Tile label="Log loss (lower = better)" value={f3(main!.log_loss)}
                  sub={hasBase ? `before ${f3(cur.models.base.log_loss)} · souls only ${f3(cur.models.souls_only.log_loss)} · coin ${f3(cur.models.coin.log_loss)}`
                               : `souls only ${f3(cur.models.souls_only.log_loss)} · coin flip ${f3(cur.models.coin.log_loss)}`} />
            <Tile label="Brier score (lower = better)" value={f3(main!.brier)}
                  sub={`${hasBase ? `before ${f3(cur.models.base.brier)} · ` : ""}souls only ${f3(cur.models.souls_only.brier)} · coin 0.250`} />
            <Tile label="Calibration error (ECE)" value={pct(cur.ece_unified ?? cur.ece, 1)}
                  sub={`AUC ${f3(main!.auc)} · ${int(cur.n_test)} test matches`} />
          </div>
        )}

        {splitId === "time" && sp?.previous_model && sp.test_day && (
          <PatchCheck pm={sp.previous_model} sp={sp} patch={data?.latest_patch ?? null} />
        )}

        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-head">
            <div>
              <h2>Log loss by minute</h2>
              <span className="muted small">
                How surprised the model is by real results, averaged over test matches. Lower is better; a coin flip
                scores 0.693. Shaded column = selected minute.
              </span>
            </div>
            <ViewToggle value={view} onChange={setView} />
          </div>
          {view === "chart" ? (
            <>
              <div className="legend">
                <span><i className="ln" style={{ background: "var(--series)" }} />{hasUni ? "Full model" : "Per-minute model"}</span>
                {hasLive && <span><i className="ln" style={{ background: "var(--cat-2)" }} />Live model (live-API fields only)</span>}
                {hasBase && <span><i className="ln" style={{ background: "var(--cat-3)" }} />Before the new factors</span>}
                <span><i className="ln" style={{ background: "var(--muted)" }} />Souls lead only</span>
                <span><i className="ln" style={{ background: "var(--axis)" }} />Coin flip</span>
              </div>
              <LossLines yLabel="Log loss" format={f3} highlightX={cur?.minute}
                reference={{ y: Math.log(2), label: "coin flip" }}
                series={[
                  { id: "souls", label: "souls lead only", color: "var(--muted)",
                    points: mins.map((m) => ({ x: m.minute, y: m.models.souls_only.log_loss })) },
                  ...(hasLive ? [{ id: "live", label: "live model", color: "var(--cat-2)",
                    points: mins.map((m) => ({ x: m.minute, y: m.models.live.log_loss })) }] : []),
                  ...(hasBase ? [{ id: "base", label: "before the new factors", color: "var(--cat-3)",
                    points: mins.map((m) => ({ x: m.minute, y: m.models.base.log_loss })) }] : []),
                  { id: "main", label: hasUni ? "full model" : "per-minute model", color: "var(--series)",
                    points: mins.map((m) => ({ x: m.minute, y: (m.models.unified ?? m.models.full).log_loss })) },
                ]} />
              {cur && (
                <ul className="muted small" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                  {cur.new_info && hasBase && (
                    <li>
                      New factors (player history, hero pairs, lane state, respawn timers) at minute {cur.minute}:{" "}
                      {verdict(cur.new_info, "better", "worse")}, log loss {f4(cur.new_info.delta_log_loss)} lower
                      (95% CI {ci(cur.new_info)}).
                    </li>
                  )}
                  {uvf && (
                    <li>
                      One model for the whole game vs a separate model per minute:{" "}
                      {verdict(uvf, "better", "worse")}, {f4(uvf.delta_log_loss)} (95% CI {ci(uvf)}).
                      {sp?.unified && <> Trained on {int(sp.unified.train_matches)} matches, {sp.unified.iterations} trees.</>}
                    </li>
                  )}
                  {hasLive && (
                    <li>
                      Live model, using only what the live-matches API shows during a game: log loss{" "}
                      {f3(cur.models.live.log_loss)}, picks the winner {pct(cur.models.live.accuracy)} of the time.
                    </li>
                  )}
                  {cur.models.stream && (
                    <li>
                      Stream model, used when tracking a match in progress (current per-player stats and objectives
                      from the live broadcast, without the few fields it lacks): log loss{" "}
                      {f3(cur.models.stream.log_loss)}, picks the winner {pct(cur.models.stream.accuracy)} of the time.
                    </li>
                  )}
                </ul>
              )}
            </>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Minute</th><th>Test matches</th><th>Log loss: full model</th><th>per-minute</th>
                  {hasBase && <th>before new factors</th>}{hasLive && <th>live model</th>}<th>souls only</th>
                  <th>Accuracy</th>{hasLive && <th>live</th>}<th>Brier</th><th>AUC</th><th>ECE</th></tr></thead>
                <tbody>
                  {mins.map((m) => {
                    const b = m.models.unified ?? m.models.full;
                    return (
                      <tr key={m.minute}>
                        <td>{m.minute}</td><td>{int(m.n_test)}</td>
                        <td>{m.models.unified ? f4(m.models.unified.log_loss) : "–"}</td>
                        <td>{f4(m.models.full.log_loss)}</td>
                        {hasBase && <td>{f4(m.models.base.log_loss)}</td>}
                        {hasLive && <td>{f4(m.models.live.log_loss)}</td>}
                        <td>{f4(m.models.souls_only.log_loss)}</td>
                        <td>{pct(b.accuracy)}</td>{hasLive && <td>{pct(m.models.live.accuracy)}</td>}
                        <td>{f4(b.brier)}</td><td>{f3(b.auc)}</td><td>{pct(m.ece_unified ?? m.ece, 1)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {cur && (
          <div className="card" style={{ marginBottom: 16 }}>
            <h2>What each factor group adds at minute {cur.minute} <span className="muted small">(per-minute model)</span></h2>
            <span className="muted small">
              The model is refit without one group at a time. Bar = share of the model's improvement over a coin flip
              that is lost without it (95% CI, paired over the same test matches). Groups overlap, so the shares can add
              up to less than 100%. Everything beyond the souls lead adds{" "}
              <b>{pct(gain > 0 ? cur.beyond_souls.delta_log_loss / gain : 0)}</b> of the gain.
            </span>
            <EffectBars rows={ablRows} label="Share of the gain lost without each group" tick={(v) => `${Math.round(v)}%`} minExtent={10} />
          </div>
        )}

        {cur && (
          <div className="card" style={{ marginBottom: 16 }}>
            <h2>Calibration at minute {cur.minute}{hasUni && <span className="muted small"> (full model)</span>}</h2>
            <span className="muted small">
              Test matches grouped by predicted win chance. On the diagonal, a predicted 70% wins 70% of the time.
              Average gap (ECE): {pct(cur.ece_unified ?? cur.ece, 1)}{hasUni && <> · per-minute model: {pct(cur.ece, 1)}</>}. Bars = 95% CI.
            </span>
            <Calibration bins={cur.calibration_unified ?? cur.calibration} />
          </div>
        )}

        {em && em.minutes.length > 0 && (
          <div className="card" style={{ marginBottom: 16 }}>
            <h2>Every game minute</h2>
            <span className="muted small">
              The full model at each minute from 1 to {emLast}, on {int(em.matches)} test matches that have a row per minute.
              Player stats are only recorded every 3 to 5 minutes, so between those snapshots the model works with the
              last recorded values (up to 4 minutes old) and is told how old they are; objectives, deaths and respawn
              timers are exact at every minute. That is why the line steps down at each snapshot.
            </span>
            <LossLines yLabel="Log loss" format={f3} reference={{ y: Math.log(2), label: "coin flip" }}
              series={[{ id: "em", label: "full model", color: "var(--series)",
                points: em.minutes.map((m) => ({ x: m.minute, y: m.log_loss })) }]} />
            {emAll && (
              <p className="muted small" style={{ margin: "6px 0 8px" }}>
                Training on every minute instead of only the snapshot minutes, tested between snapshots:{" "}
                {verdict(emAll, "better", "worse")}, log loss {f4(emAll.delta_log_loss)} lower (95% CI {ci(emAll)}).
              </p>
            )}
            <div className="table-wrap">
              <table>
                <thead><tr><th>Minutes (between snapshots)</th><th>Rows</th><th>Log loss: trained on every minute</th>
                  <th>trained on snapshots only</th><th>Difference (95% CI)</th><th>ECE: every minute</th><th>snapshots only</th></tr></thead>
                <tbody>
                  {em.between_snapshots.map((b) => (
                    <tr key={`${b.from}-${b.to}`}>
                      <td>{b.from === 1 && b.to === emLast ? "All" : `${b.from}–${b.to}`}</td><td>{int(b.rows)}</td>
                      <td>{f4(b.every_minute_log_loss)}</td><td>{f4(b.snapshot_only_log_loss)}</td>
                      <td>{f4(b.delta_log_loss)} ({ci(b)})</td>
                      <td>{pct(b.every_minute_ece, 1)}</td><td>{pct(b.snapshot_only_ece, 1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {sp?.segments && sp.segments.length > 0 && (
          <div className="card" style={{ marginBottom: 16 }}>
            <h2>By queue</h2>
            <span className="muted small">
              The full model on each kind of match, all snapshot minutes together. The queue is an input, so the model
              can be more or less sure in each. A match can be in more than one row. The notes below test simple
              per-minute models; because separate weights win for ranked, the full model keeps its own weights per queue.
            </span>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Matches</th><th>Test matches</th><th>Accuracy</th><th>Log loss</th><th>Brier</th><th>AUC</th><th>ECE</th></tr></thead>
                <tbody>
                  {sp.segments.map((s) => (
                    <tr key={s.id}>
                      <td>{s.label}</td><td>{int(s.matches)}</td><td>{pct(s.accuracy)}</td><td>{f4(s.log_loss)}</td>
                      <td>{f4(s.brier)}</td><td>{f3(s.auc)}</td><td>{pct(s.ece, 1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {(sp.segment_models ?? []).length > 0 && (
              <>
                <h3 style={{ margin: "16px 0 2px", fontSize: 14 }}>A separate model per queue and rank?</h3>
                <span className="muted small">
                  Each row trains a full model on that kind of match only and tests it against the shared full model on
                  the same held-out matches. A separate model is used only where it is reliably better (95% CI above zero).
                </span>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Trained and tested on</th><th>Training matches</th><th>Test matches</th><th>Own model log loss</th>
                      <th>Shared model log loss</th><th>Gain (95% CI)</th><th>Own accuracy</th><th>Shared accuracy</th><th>Verdict</th></tr></thead>
                    <tbody>
                      {sp.segment_models!.map((m) => (
                        <tr key={m.id}>
                          <td>{m.label}</td><td>{int(m.train_matches)}</td><td>{int(m.matches)}</td>
                          {m.own && m.shared && m.own_vs_shared ? (
                            <>
                              <td>{f4(m.own.log_loss)}</td><td>{f4(m.shared.log_loss)}</td>
                              <td>{f4(m.own_vs_shared.delta_log_loss)} ({ci(m.own_vs_shared)})</td>
                              <td>{pct(m.own.accuracy)}</td><td>{pct(m.shared.accuracy)}</td>
                              <td>{m.used ? "Own model used" : m.own_vs_shared.ci_high < 0 ? "Shared is better" : "No real difference"}</td>
                            </>
                          ) : <td colSpan={6}>Too few matches to train a model</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {(sp.queue_models ?? []).length > 0 && (
              <ul className="muted small" style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                {sp.queue_models!.map((q) => (
                  <li key={q.queue}>
                    <b>{q.label}:</b> a model trained only on {q.label.toLowerCase()} matches vs the shared one:{" "}
                    {verdict(q.own_vs_shared, "separate is better", "shared is better")} (log loss {f4(q.own_log_loss)} vs{" "}
                    {f4(q.shared_log_loss)}; difference {f4(q.own_vs_shared.delta_log_loss)}, 95% CI {ci(q.own_vs_shared)}).
                    {q.rank_vs_own && (
                      <> Adding the teams' rank gap: {verdict(q.rank_vs_own, "helps", "hurts")} ({f4(q.rank_vs_own.delta_log_loss)},
                        95% CI {ci(q.rank_vs_own)}).</>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Loading>

      <p className="note">
        <span aria-hidden>ⓘ</span>
        <span>
          <b>Full model</b>: one gradient-boosted model over all game minutes, so it can give a win chance at any
          moment. It takes a straight-line score of all factors as one input, treats both teams the same, and is
          recalibrated on matches it never trained on. Ranked and unranked matches get their own weights, and ranked
          matches also use the teams' rank gap. <b>Live model</b>: the same, limited to what the live-matches
          API shows during a game (team souls, objectives, heroes, players); it has no kills, deaths or per-player
          stats. <b>Stream model</b>: the full model without the few fields the live broadcast lacks (souls lost on
          death, total time dead, Mid-Boss claims, last hits, rank gap); it scores a match you track by ID.{" "}
          <b>Two ways to test.</b> “Newest day held out” trains on earlier days and tests on the latest, like a
          live system would; it's the honest number. “Random 20% of matches” mixes days, so it can look slightly
          better. Either way, no match is in both training and test, and hero and player history comes only from days
          before each match.
        </span>
      </p>
    </>
  );
}

function PatchCheck({ pm, sp, patch }: { pm: PreviousModel; sp: SplitEval; patch: string | null }) {
  const [view, setView] = useState<"chart" | "table">("chart");
  const newPatch = !!patch && pm.patch !== patch;
  const nw = pm.new_overall;
  const d = pm.new_vs_previous;
  const byMin = new Map(sp.minutes.map((m) => [m.minute, m]));
  const rows = pm.minutes.filter((m) => byMin.get(m.minute)?.models.unified);
  const trainedOn = `${pm.train_first_day ? date(pm.train_first_day) : "?"} – ${date(dayBefore(pm.held_out_day))}`;
  // early game (minutes 3-15): where pre-game factors (draft, players) carry most of the weight
  const early = rows.filter((m) => m.minute <= 15);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / Math.max(v.length, 1);
  const eceEarly = { prev: mean(early.map((m) => m.ece)), new: mean(early.map((m) => { const n = byMin.get(m.minute)!; return n.ece_unified ?? n.ece; })) };
  const accGap = nw ? Math.abs(nw.accuracy - pm.overall.accuracy) : 1;
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-head">
        <div>
          <h2>{newPatch ? `After the ${date(patch!)} patch` : "Previous model on the new test day"}</h2>
          <span className="muted small">
            {newPatch && PATCH_NOTES[patch!] ? PATCH_NOTES[patch!] + " " : ""}
            The model was retrained on {sp.train_days} days{newPatch ? " that are all after the patch" : ""} and tested
            on {date(sp.test_day!)}. The previous model, trained on {trainedOn}{newPatch ? ", before the patch" : ""},
            is scored on the same {int(sp.matches_test)} test matches.
          </span>
          {nw && d && (
            <p className="small" style={{ margin: "8px 0 0", maxWidth: 760 }}>
              <b>What the patch changed for the model: {d.ci_low > 0 && accGap < 0.005 ? "very little" : d.ci_low > 0 ? "a measurable amount" : "nothing measurable"}.</b>{" "}
              {accGap < 0.005
                ? `Both models pick the winner equally often (${pct(nw.accuracy)} vs ${pct(pm.overall.accuracy)}). `
                : `The retrained model picks the winner ${pct(nw.accuracy)} of the time, the previous one ${pct(pm.overall.accuracy)}. `}
              The clearest change is calibration in the first 15 minutes, where the draft and the players' history carry
              the most weight: the previous model's percentages were off by {pct(eceEarly.prev, 1)} on average there, the
              retrained model's by {pct(eceEarly.new, 1)}. Later in the game souls and objectives decide, and those mean
              the same after a balance patch.
              {newPatch && " Hero strength in the draft factors still comes from games before the patch: the model waits for a week of new games before it uses only post-patch ones."}
            </p>
          )}
        </div>
        <ViewToggle value={view} onChange={setView} />
      </div>
      {nw && (
        <div className="tiles" style={{ margin: "12px 0" }}>
          <Tile label="Log loss: retrained vs previous" value={`${f3(nw.log_loss)} vs ${f3(pm.overall.log_loss)}`}
                sub={d ? `${verdict(d, "retrained is better", "previous was better")}: ${f4(d.delta_log_loss)} (95% CI ${ci(d)})` : ""} />
          <Tile label="Picks the winner" value={`${pct(nw.accuracy)} vs ${pct(pm.overall.accuracy)}`}
                sub="all snapshot minutes together" />
          <Tile label="Calibration error (ECE)" value={`${pct(nw.ece, 2)} vs ${pct(pm.overall.ece, 2)}`}
                sub="gap between predicted and real win rates" />
        </div>
      )}
      {view === "chart" ? (
        <>
          <div className="legend">
            <span><i className="ln" style={{ background: "var(--series)" }} />Retrained{newPatch ? " after the patch" : ""}</span>
            <span><i className="ln" style={{ background: "var(--cat-2)" }} />Previous model{newPatch ? " (before the patch)" : ""}</span>
          </div>
          <p className="muted small" style={{ margin: "0 0 6px" }}>
            Calibration error by game minute (lower is better). Log loss and accuracy by minute are in the table view.
          </p>
          <LossLines yLabel="Calibration error" format={(v) => pct(v, 1)}
            series={[
              { id: "prev", label: "previous model", color: "var(--cat-2)",
                points: rows.map((m) => ({ x: m.minute, y: m.ece })) },
              { id: "new", label: "retrained", color: "var(--series)",
                points: rows.map((m) => { const n = byMin.get(m.minute)!; return { x: m.minute, y: n.ece_unified ?? n.ece }; }) },
            ]} />
        </>
      ) : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Minute</th><th>Log loss: retrained</th><th>previous</th><th>Accuracy: retrained</th>
              <th>previous</th><th>ECE: retrained</th><th>previous</th></tr></thead>
            <tbody>
              {rows.map((m) => {
                const n = byMin.get(m.minute)!;
                return (
                  <tr key={m.minute}>
                    <td>{m.minute}</td><td>{f4(n.models.unified.log_loss)}</td><td>{f4(m.log_loss)}</td>
                    <td>{pct(n.models.unified.accuracy)}</td><td>{pct(m.accuracy)}</td>
                    <td>{pct(n.ece_unified ?? n.ece, 1)}</td><td>{pct(m.ece, 1)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="card tile">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      <div className="sub">{sub}</div>
    </div>
  );
}

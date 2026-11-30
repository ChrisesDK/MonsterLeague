import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { spriteUrl } from '@oml/art';
import { content, type Dex } from '@oml/data';
import {
  chooseAiAction,
  getLegalActions,
  getMaxHp,
  getMove,
  inReplacementPhase,
  resolveTurn,
  type Action,
  type BattleEvent,
  type BattleState,
  type CreatureInstance,
  type SideIndex,
  type TurnResult,
} from '@oml/engine';
import { creatureName, eventText } from './eventText';
import { applyChoice, collectChoices, type PostBattleChoice } from './postBattle';
import type { Translate } from './i18n';
import { applyEvent, viewFromState, type BattleView, type CreatureView } from './view';
import { buzz } from './ui/feedback';

export type Speed = 'normal' | 'fast';

interface Props {
  initial: BattleState;
  t: Translate;
  /** Text/animation speed; fast halves delays and animation lengths. */
  speed?: Speed;
  /** Called with every state the player can resume from (initial, then after each turn). */
  onSave: (state: BattleState) => void;
  /** stillRunning = paused (state saved) rather than finished; `state` is the latest state. */
  onExit: (stillRunning: boolean, state: BattleState) => void;
  /** Called for every action the player submits (for playtest counters). */
  onAction?: (action: Action, state: BattleState) => void;
  /** Label of the button shown when the battle is over (default "New battle"). */
  endLabel?: string;
  /** Content for this battle (the tutorial uses an easier catch rate). */
  dex?: Dex;
  /** Called after every resolved turn with its events (the map game saves state + choices). */
  onTurn?: (result: TurnResult) => void;
  /**
   * Ask learn-move / evolve questions inside the battle screen (dev and playtest pages).
   * The map game asks them from its save instead, so answers are saved.
   */
  askChoices?: boolean;
  /** A short guide line shown above the controls (tutorial battle). */
  guide?: string;
  reduceMotion?: boolean;
}

type Panel = 'main' | 'switch' | 'bag' | 'target';
interface Anim {
  uid: string;
  cls: string;
  n: number;
}

const TEXT_MS = 750;
/** The HP bar's slide (CSS .hpfill, 0.45 s) and the pause after it before the picker closes. */
/** An item's HP slide on the picker (owner: it was too quick to see), then a short look. */
const HP_SLIDE_MS = 800;
const AFTER_ITEM_MS = 500;
const SILENT_MS = 220;
/** Fast speed: about half the delays (and half-length animations via CSS). */
const FAST_FACTOR = 0.5;

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function animFor(e: BattleEvent): { uid: string; cls: string } | null {
  switch (e.type) {
    case 'move_used':
      return { uid: e.uid, cls: e.side === 0 ? 'anim-lunge-up' : 'anim-lunge-down' };
    case 'damage':
    case 'status_damage':
      return { uid: e.uid, cls: 'anim-hit' };
    case 'heal':
    case 'level_up':
      return { uid: e.uid, cls: 'anim-glow' };
    case 'status_applied':
      return { uid: e.uid, cls: 'anim-pulse' };
    case 'stat_change':
      return { uid: e.uid, cls: e.stages >= 0 ? 'anim-rise' : 'anim-sink' };
    case 'switch':
      return { uid: e.uid, cls: 'anim-enter' };
    case 'miss':
      return { uid: e.uid, cls: 'anim-wobble' };
    default:
      return null;
  }
}

/** Spark directions for the catch / level-up burst. */
const SPARKS: [number, number][] = Array.from({ length: 10 }, (_, i) => {
  const a = (i / 10) * 2 * Math.PI;
  return [Math.round(Math.cos(a) * 90), Math.round(Math.sin(a) * 70)];
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function BattleScreen({
  initial,
  t,
  speed = 'normal',
  onSave,
  onExit,
  onAction,
  endLabel,
  dex = content,
  onTurn,
  askChoices = true,
  guide,
  reduceMotion: reduceMotionSetting = false,
}: Props) {
  const [state, setState] = useState(initial);
  const [view, setView] = useState<BattleView>(() => viewFromState(initial, dex));
  const [log, setLog] = useState<string>('');
  const [anim, setAnim] = useState<Anim | null>(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<Panel>('main');
  const [pendingItem, setPendingItem] = useState<string | null>(null);
  /** Move-learn and evolution decisions, shown as modals once the battle is over. */
  const [choices, setChoices] = useState<PostBattleChoice[]>([]);
  /** The player's team after post-battle decisions (outside the battle state). */
  const [team, setTeam] = useState<CreatureInstance[] | null>(null);
  const alive = useRef(true);
  const skip = useRef(false);
  const animCounter = useRef(0);
  /**
   * Owner: menus close when the player is done with them, not when the turn has played. The
   * creature an item is used on (its card's HP slides, then the picker closes), its HP as
   * shown while the turn plays, and the creature just sent in (its moves show at once).
   */
  const itemTarget = useRef<string | null>(null);
  const [itemTargetUid, setItemTargetUid] = useState<string | null>(null);
  const [hpShown, setHpShown] = useState<Record<string, number>>({});
  const [ppShown, setPpShown] = useState<Record<string, number[]>>({});
  const [sentIn, setSentIn] = useState<string | null>(null);
  /** Catch / level-up celebration over the stage (M2d feedback). */
  const [burst, setBurst] = useState<{ kind: 'catch' | 'levelUp'; n: number } | null>(null);

  useEffect(() => {
    alive.current = true;
    if (initial.result === 'ongoing') onSave(initial);
    return () => {
      alive.current = false;
    };
    // Save once per battle; onSave identity changes must not re-save.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial]);

  const reducedMotion = reduceMotionSetting || prefersReducedMotion();
  const factor = speed === 'fast' ? FAST_FACTOR : 1;
  const textMs = TEXT_MS * factor;
  const silentMs = reducedMotion ? 0 : SILENT_MS * factor;

  /** Waits, and holds playback while the app is in the background (GDD: battles pause). */
  async function wait(ms: number) {
    await sleep(ms);
    while (alive.current && typeof document !== 'undefined' && document.hidden) await sleep(250);
  }

  const replacing = inReplacementPhase(state) && state.sides[0].needsReplacement;
  const over = state.result !== 'ongoing';
  const legal = over ? [] : getLegalActions(state, 0, dex);
  const isLegal = (a: Action) => legal.some((l) => JSON.stringify(l) === JSON.stringify(a));
  const me = state.sides[0];
  const active = me.team[me.active]!;

  useEffect(() => {
    if (busy) return;
    if (over) return;
    if (replacing) {
      setPanel('switch');
      setLog(t('ui.chooseReplacement'));
    } else {
      setLog(t('ui.whatWillDo', { name: creatureName(active, t) }));
    }
  }, [busy, over, replacing, active, t]);

  async function play(prev: BattleState, result: TurnResult) {
    setBusy(true);
    skip.current = false;
    let v = viewFromState(prev, dex);
    for (const event of result.events) {
      if (!alive.current) return;
      v = applyEvent(v, event, prev, dex);
      setView(v);
      const text = eventText(event, prev, t);
      if (text) setLog(text);
      const a = animFor(event);
      if (a) setAnim({ ...a, n: ++animCounter.current });
      if (event.type === 'caught') {
        setBurst({ kind: 'catch', n: ++animCounter.current });
        buzz('catch');
      } else if (event.type === 'level_up' && prev.sides[0].team.some((c) => c.uid === event.uid)) {
        setBurst({ kind: 'levelUp', n: ++animCounter.current });
        buzz('levelUp');
      }
      // an item on one of the player's creatures: its HP slides (starting with the message),
      // a short pause, the picker closes and the moves show (greyed out while the turn plays on)
      const target = itemTarget.current;
      const forTarget =
        target !== null &&
        'uid' in event &&
        event.uid === target &&
        (event.type === 'heal' || event.type === 'status_cured' || event.type === 'pp_restored');
      // the slide starts with "Used … on …" (owner: it came a second late and too fast to see)
      if (target !== null && event.type === 'item_used' && event.uid === target) {
        // the item's own effect is the next event for that creature
        const e = result.events
          .slice(result.events.indexOf(event) + 1)
          .find((x) => 'uid' in x && x.uid === target);
        if (e?.type === 'heal') setHpShown((h) => ({ ...h, [target]: e.hp }));
        if (e?.type === 'pp_restored') setPpShown((p) => ({ ...p, [target]: e.pp }));
      }
      const said = text ? textMs : silentMs;
      if (!skip.current) await wait(said);
      if (forTarget) {
        // the slide began with the item message, a message ago
        const slide = HP_SLIDE_MS * factor;
        await wait(Math.max(0, slide - (skip.current ? 0 : 2 * said)) + AFTER_ITEM_MS * factor);
        itemTarget.current = null;
        setItemTargetUid(null);
        setPanel('main');
      }
    }
    if (!alive.current) return;
    const final = viewFromState(result.state, dex);
    setView([
      { ...final[0], caught: v[0].caught },
      { ...final[1], caught: v[1].caught },
    ]);
    setState(result.state);
    if (askChoices) setChoices((prevChoices) => collectChoices(result.events, prevChoices));
    onTurn?.(result);
    if (result.state.result === 'ongoing') onSave(result.state);
    setPanel('main');
    setPendingItem(null);
    itemTarget.current = null;
    setItemTargetUid(null);
    setHpShown({});
    setPpShown({});
    setSentIn(null);
    setBusy(false);
  }

  function submit(action: Action) {
    if (busy || over || !isLegal(action)) return;
    onAction?.(action, state);
    // the picker closes when the player is done with it (owner)
    if (action.type === 'switch') {
      setSentIn(state.sides[0].team[action.index]!.uid);
      setPanel('main');
    } else if (action.type === 'catch' || action.type === 'run' || action.type === 'move')
      setPanel('main');
    else if (action.type === 'item') {
      // owner: the creature in battle has its HP bar on the stage, so the picker closes at
      // once and only that bar slides (two bars sliding was confusing and slow); a creature on
      // the bench slides on its card, then the picker closes
      if (action.target === state.sides[0].active) setPanel('main');
      else {
        const uid = state.sides[0].team[action.target]!.uid;
        itemTarget.current = uid;
        setItemTargetUid(uid);
      }
    }
    const tier = state.sides[1].ai ?? 'wild';
    const result = resolveTurn(state, [action, chooseAiAction(state, 1, tier, dex)], dex);
    void play(state, result);
  }

  // the creature just sent in shows its moves at once (owner), greyed out while the turn plays
  const shown = (sentIn && me.team.find((c) => c.uid === sentIn)) || active;
  const movesPanel = () => {
    const outOfPp = shown.moves.every((m) => m.pp <= 0);
    if (outOfPp) {
      return (
        <div className="move-grid">
          <MoveButton
            moveId="desperate_swing"
            pp={null}
            disabled={busy}
            t={t}
            onClick={() => submit({ type: 'move', index: 0 })}
          />
        </div>
      );
    }
    return (
      <div className="move-grid" data-shown={shown.uid}>
        {[0, 1, 2, 3].map((i) => {
          const slot = shown.moves[i];
          if (!slot) return <div key={i} className="move-btn empty" aria-hidden />;
          return (
            <MoveButton
              key={i}
              moveId={slot.moveId}
              pp={{ pp: slot.pp, max: getMove(slot.moveId).pp }}
              disabled={busy || sentIn !== null || !isLegal({ type: 'move', index: i })}
              t={t}
              onClick={() => submit({ type: 'move', index: i })}
            />
          );
        })}
      </div>
    );
  };

  const teamPanel = (
    onPick: (index: number) => void,
    enabled: (index: number) => boolean,
    title?: string,
  ) => (
    <div className="list-panel">
      {title && <p className="panel-title">{title}</p>}
      {/* owner: sprites, two to a row, low cards so a team of six fits without scrolling;
          the HP bar and number slide up when an item is used */}
      <div className="battle-team">
        {me.team.map((c, i) => {
          const max = getMaxHp(c, dex);
          const hp = hpShown[c.uid] ?? c.hp;
          const pct = Math.max(0, Math.min(100, (100 * hp) / max));
          const slideMs = HP_SLIDE_MS * factor;
          const ppNow = ppShown[c.uid] ?? c.moves.map((m) => m.pp);
          return (
            <button
              key={c.uid}
              className={`creature-card battle-pick${itemTargetUid === c.uid ? ' given' : ''}`}
              data-testid={`pick-${c.uid}`}
              disabled={busy || !enabled(i)}
              onClick={() => onPick(i)}
            >
              <img src={spriteUrl(c.speciesId)} alt="" className={c.shiny ? 'shiny' : ''} />
              <strong>
                {creatureName(c, t)}
                {c.status && <span className="badge">{t(`status.short.${c.status}`)}</span>}
              </strong>
              <span className="hpbar">
                <span
                  className={`hpfill ${pct > 50 ? 'ok' : pct > 20 ? 'warn' : 'low'}`}
                  style={{ width: `${pct}%`, transitionDuration: `${slideMs}ms` }}
                />
              </span>
              <span className="muted small pick-line">
                {t('ui.level')} {c.level} · {t('ui.hp')}{' '}
                <span data-testid={`pick-hp-${c.uid}`}>
                  <CountUp value={hp} ms={slideMs} />/{max}
                </span>
                {pendingItem && dex.items[pendingItem]?.kind === 'pp' && (
                  <span data-testid={`pick-pp-${c.uid}`}>
                    {' · '}
                    {t('ui.pp', {
                      pp: ppNow.reduce((a, b) => a + b, 0),
                      max: c.moves.reduce((a, m) => a + getMove(m.moveId).pp, 0),
                    })}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
      {!replacing && !busy && (
        <button className="btn" onClick={() => setPanel('main')}>
          {t('ui.back')}
        </button>
      )}
    </div>
  );

  const bagPanel = () => {
    const items = Object.entries(me.items).filter(([, n]) => n > 0);
    const usable = (itemId: string) =>
      legal.some((a) => (a.type === 'item' || a.type === 'catch') && a.itemId === itemId);
    return (
      <div className="list-panel">
        {items.length === 0 && <p className="panel-title">{t('ui.emptyBag')}</p>}
        {items.map(([itemId, count]) => (
          <button
            key={itemId}
            className="btn list-btn"
            data-item={itemId}
            disabled={busy || !usable(itemId)}
            onClick={() => {
              if (dex.items[itemId]?.kind === 'charm') submit({ type: 'catch', itemId });
              else {
                setPendingItem(itemId);
                setPanel('target');
              }
            }}
          >
            <span>
              {t(`item.${itemId}.name`)} <span className="muted">×{count}</span>
            </span>
            <span className="muted small">{t(`item.${itemId}.desc`)}</span>
          </button>
        ))}
        <button className="btn" onClick={() => setPanel('main')}>
          {t('ui.back')}
        </button>
      </div>
    );
  };

  const answer = (value: number | boolean | null) => {
    const choice = choices[0]!;
    const current = team ?? state.sides[0].team;
    const before = current.find((c) => c.uid === choice.uid)!;
    const next = applyChoice(current, choice, value, dex);
    const after = next.find((c) => c.uid === choice.uid)!;
    const name = creatureName(before, t);
    if (choice.kind === 'learn') {
      const move = t(`move.${choice.moveId}.name`);
      setLog(
        typeof value === 'number'
          ? t('ui.learn.done', { name, old: t(`move.${before.moves[value]!.moveId}.name`), move })
          : t('ui.learn.skipped', { name, move }),
      );
    } else {
      setLog(
        after.speciesId !== before.speciesId
          ? t('ui.evolve.done', { name, into: t(`species.${after.speciesId}.name`) })
          : t('ui.evolve.declined', { name }),
      );
    }
    setTeam(next);
    setChoices(choices.slice(1));
  };

  const modal = (() => {
    if (!over || busy || choices.length === 0) return null;
    const choice = choices[0]!;
    const creature = (team ?? state.sides[0].team).find((c) => c.uid === choice.uid);
    if (!creature) return null;
    const name = creatureName(creature, t);
    if (choice.kind === 'learn') {
      const move = t(`move.${choice.moveId}.name`);
      return (
        <div className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div className="modal-card">
            <h2 id="modal-title">{t('ui.learn.title', { name, move })}</h2>
            <p className="muted">{t('ui.learn.prompt')}</p>
            {creature.moves.map((m, i) => (
              <button key={m.moveId} className="btn list-btn" onClick={() => answer(i)}>
                {t('ui.learn.forget', { move: t(`move.${m.moveId}.name`) })}
              </button>
            ))}
            <button className="btn" onClick={() => answer(null)}>
              {t('ui.learn.skip', { move })}
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div className="modal-card">
          <h2 id="modal-title">
            {t('ui.evolve.title', { name, into: t(`species.${choice.into}.name`) })}
          </h2>
          <button className="btn primary" onClick={() => answer(true)}>
            {t('ui.evolve.yes')}
          </button>
          <button className="btn" onClick={() => answer(false)}>
            {t('ui.evolve.no')}
          </button>
        </div>
      </div>
    );
  })();

  let controls: ReactNode;
  if (over && !busy) {
    controls = (
      <div className="list-panel">
        <p className="result">{t(`ui.result.${state.result}`)}</p>
        <button className="btn primary" onClick={() => onExit(false, state)}>
          {endLabel ?? t('ui.newBattle')}
        </button>
      </div>
    );
  } else if (panel === 'switch' || replacing) {
    controls = teamPanel(
      (index) => submit({ type: 'switch', index }),
      (index) => isLegal({ type: 'switch', index }),
      replacing ? t('ui.chooseReplacement') : undefined,
    );
  } else if (panel === 'bag') {
    controls = bagPanel();
  } else if (panel === 'target' && pendingItem) {
    controls = teamPanel(
      (target) => submit({ type: 'item', itemId: pendingItem, target }),
      (target) => isLegal({ type: 'item', itemId: pendingItem, target }),
      t('ui.chooseTarget'),
    );
  } else {
    controls = (
      <>
        {movesPanel()}
        <div className="action-row">
          <button className="btn" disabled={busy} onClick={() => setPanel('switch')}>
            {t('ui.switch')}
          </button>
          <button className="btn" disabled={busy} onClick={() => setPanel('bag')}>
            {t('ui.bag')}
          </button>
          <button
            className="btn"
            disabled={busy || !isLegal({ type: 'run' })}
            onClick={() => submit({ type: 'run' })}
          >
            {t('ui.run')}
          </button>
        </div>
      </>
    );
  }

  return (
    <main
      className={`battle${speed === 'fast' ? ' fast' : ''}${reducedMotion ? ' reduce-motion' : ''}`}
      data-busy={busy ? 'true' : 'false'}
      data-over={over ? 'true' : 'false'}
      data-replacing={replacing ? 'true' : 'false'}
    >
      <div className="topbar">
        <span className="muted small">
          {state.kind === 'wild' ? '' : t(`trainer.${state.sides[1].name ?? ''}.name`)}
        </span>
        <button
          className="btn small-btn"
          disabled={busy || over}
          onClick={() => onExit(true, state)}
        >
          {t('ui.pause')}
        </button>
      </div>
      <section className="arena-field">
        <Combatant side={1} view={view[1]} anim={anim} t={t} dex={dex} />
        <Combatant side={0} view={view[0]} anim={anim} t={t} dex={dex} />
        {burst && !reducedMotion && (
          <div
            key={burst.n}
            className={`burst ${burst.kind === 'catch' ? 'catch' : 'level-up'}`}
            aria-hidden
          >
            {SPARKS.map(([dx, dy], i) => (
              <i
                key={i}
                className="spark"
                style={{ '--dx': `${dx}px`, '--dy': `${dy}px` } as CSSProperties}
              />
            ))}
            <span className="burst-label">
              {t(burst.kind === 'catch' ? 'ui.burst.caught' : 'ui.burst.levelUp')}
            </span>
          </div>
        )}
      </section>
      <p className="log" aria-live="polite" onClick={() => (skip.current = true)}>
        {log}
      </p>
      <section className="controls">
        {guide && !over && (
          <p className="battle-guide" role="note" data-testid="battle-guide">
            {guide}
          </p>
        )}
        {controls}
      </section>
      {modal}
    </main>
  );
}

function MoveButton({
  moveId,
  pp,
  disabled,
  t,
  onClick,
}: {
  moveId: string;
  pp: { pp: number; max: number } | null;
  disabled: boolean;
  t: Translate;
  onClick: () => void;
}) {
  const move = getMove(moveId);
  return (
    <button
      className="move-btn"
      style={{ '--type-color': content.typeColors[move.type] } as CSSProperties}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="move-name">{t(`move.${moveId}.name`)}</span>
      <span className="move-meta">
        <span className="type-chip">{t(`type.${move.type}.name`)}</span>
        {pp && <span>{t('ui.pp', { pp: pp.pp, max: pp.max })}</span>}
      </span>
    </button>
  );
}

function Combatant({
  side,
  view,
  anim,
  t,
  dex,
}: {
  side: SideIndex;
  view: CreatureView;
  anim: Anim | null;
  t: Translate;
  dex: Dex;
}) {
  const species = dex.species[view.speciesId]!;
  const hpPct = Math.max(0, Math.min(100, (100 * view.hp) / view.maxHp));
  const hpClass = hpPct > 50 ? 'ok' : hpPct > 20 ? 'warn' : 'low';
  const animCls = anim && anim.uid === view.uid ? anim.cls : '';
  return (
    <div className={`combatant side-${side}`}>
      <div className="plate">
        <div className="plate-head">
          <strong>
            {creatureName(view, t)}
            {view.shiny && (
              <span className="shiny-mark inline" data-testid="name-glimmer" title={t('ui.shiny')}>
                {' '}
                ✦
              </span>
            )}
          </strong>
          <span>
            {view.status && <span className="badge">{t(`status.short.${view.status}`)}</span>}
            <span className="muted">
              {' '}
              {t('ui.level')} {view.level}
            </span>
          </span>
        </div>
        <div
          className="hpbar"
          role="meter"
          aria-valuemin={0}
          aria-valuemax={view.maxHp}
          aria-valuenow={view.hp}
        >
          <div className={`hpfill ${hpClass}`} style={{ width: `${hpPct}%` }} />
        </div>
        {side === 0 && (
          <div className="hpnum">
            {view.hp}/{view.maxHp}
          </div>
        )}
      </div>
      <div
        key={`${view.uid}-${anim && anim.uid === view.uid ? anim.n : 0}`}
        className={`sprite art ${animCls} ${view.fainted ? 'fainted' : ''} ${view.caught ? 'caught' : ''}${view.shiny ? ' shiny' : ''}`}
        data-shiny={view.shiny ? 'true' : undefined}
        role="img"
        aria-label={t(`species.${view.speciesId}.name`)}
      >
        <img src={spriteUrl(view.speciesId)} alt="" draggable={false} />
        {view.shiny && (
          <span className="shiny-mark" title={t('ui.shiny')}>
            ✦
          </span>
        )}
        <span className="type-tag">
          {species.types.map((ty) => (
            <span key={ty} style={{ background: dex.typeColors[ty] }}>
              {t(`type.${ty}.icon`)}
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}

/** A number that counts to its new value over `ms` (the HP beside a sliding bar, owner). */
function CountUp({ value, ms }: { value: number; ms: number }) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = from.current;
    if (start === value || ms <= 0) {
      from.current = value;
      setShown(value);
      return;
    }
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      const eased = 1 - (1 - k) * (1 - k);
      const v = Math.round(start + (value - start) * eased);
      from.current = v;
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, ms]);
  return <>{shown}</>;
}

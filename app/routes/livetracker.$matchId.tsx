import { useState, useRef, useEffect } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { LiveTracker, type MatchState, type RawEvent } from '~/engine/LiveTracker';
import { WebSocketClient } from '~/engine/WebSocketClient';
import {
  fetchMatchInfo,
  computeMatchMinute,
  matchStatusText,
  isMatchFinished,
  isMatchNotStarted,
  isMatchInProgress,
  type ApiMatchInfo,
} from '~/lib/matchInfo';
import { getWsUrl } from '~/lib/ws';
import FieldView from '~/components/FieldView';
import Loading from '~/components/Loading';
import { normalizeLang, uiText, type Lang } from '~/i18n/translations';

export function meta({ location }: { location: { search: string } }) {
  const lang = normalizeLang(new URLSearchParams(location.search).get('lang'));
  return [
    { title: uiText(lang, 'metaTitle') },
    { name: 'description', content: uiText(lang, 'metaTitle') },
  ];
}

interface WsMessage {
  matchId?: string;
  event?: Record<string, unknown>;
  ts?: number;
  snapshot?: boolean;
  /** 服务端在发送时刻计算的当前比赛时间（毫秒） */
  matchTimeMs?: number;
  /** 比赛时钟是否在走表（服务端合并后的 TT 状态） */
  clockRunning?: boolean;
  /** 服务端确认当前比赛不在实时推送中，没有实时动画数据 */
  noTracker?: boolean;
}

type Phase = 'loading' | 'not-found' | 'connecting' | 'live' | 'no-tracker' | 'error';

/** How long to wait for the first WS message before falling back to the
 *  static board. The backend answers every subscribe immediately — a snapshot
 *  for tracked matches, `noTracker: true` otherwise — so this only covers
 *  older backends and lost frames. */
const SNAPSHOT_GRACE_MS = 8_000;

function adaptMessage(msg: WsMessage): RawEvent[] {
  const raw: Record<string, unknown> = {};
  const ev = msg.event;
  if (ev) {
    for (const [k, v] of Object.entries(ev)) {
      if (v === undefined || v === null) continue;
      // TeamKits 是 [主队, 客队] 对象数组（TC 球衣主色），不能当普通标量丢弃，
      // 否则 LiveTracker 永远拿不到球衣颜色，只能显示默认色。
      if (k === 'TeamKits' && Array.isArray(v)) {
        raw.TeamKits = v;
      } else if (typeof v !== 'object') {
        raw[k] = String(v);
      }
    }
  }
  // 服务端时钟是消息级元数据，注入事件后交给 LiveTracker 统一消费
  if (typeof msg.matchTimeMs === 'number') {
    raw.matchTimeMs = String(Math.round(msg.matchTimeMs));
  }
  if (typeof msg.clockRunning === 'boolean') {
    raw.clockRunning = String(msg.clockRunning);
  }
  // 快照标记：LiveTracker 收到后只按 VC 还原状态，忽略快照里可能过期的 XY
  if (msg.snapshot === true) {
    raw.snapshot = 'true';
  }

  return Object.keys(raw).length > 0 ? [raw as RawEvent] : [];
}

const INITIAL_STATE: MatchState = {
  ballPos: null, activeTooltip: null, currentVC: null, currentPG: '',
  possession: null, playing: false, speed: 10, t: 0, totalMs: 0,
  score: '0-0', minute: "0'", statusText: 'LIVE', zoneAnim: null,
  goalCelebrating: false, closeupArt: null, shootout: null, breakStats: null,
};

/** Copy the REST match details onto the tracker so a match without a live
 *  feed still shows the correct teams, crests, score and clock. */
function applyMatchInfo(tracker: LiveTracker, match: ApiMatchInfo): void {
  const homeScore = match.homeScore?.current ?? 0;
  const awayScore = match.awayScore?.current ?? 0;
  tracker.applyDisplayMeta({
    // Match centre product rule: every surface except the team detail page
    // labels teams by shortName (the animation board is a tight layout).
    team1: match.homeTeam?.shortName || match.homeTeam?.name || '',
    team2: match.awayTeam?.shortName || match.awayTeam?.name || '',
    team1Id: match.homeTeam?.id != null ? String(match.homeTeam.id) : undefined,
    team2Id: match.awayTeam?.id != null ? String(match.awayTeam.id) : undefined,
    team1Color: match.homeTeam?.teamColors?.primary,
    team2Color: match.awayTeam?.teamColors?.primary,
    champ: match.tournament?.tournamentName || match.tournament?.subTournamentName || '',
    score: `${homeScore}-${awayScore}`,
    matchMinute: computeMatchMinute(match),
    statusText: matchStatusText(match),
    ballAtCenter: true,
  });
}

/** Centred in the animation area whenever the match has no live feed. */
function trackingNotice(match: ApiMatchInfo | null, lang: Lang): { title: string; detail: string } {
  const title = uiText(lang, 'noTrackingTitle');
  if (match && isMatchNotStarted(match)) {
    return { title, detail: uiText(lang, 'noTrackingDetailScheduled') };
  }
  if (match && isMatchFinished(match)) {
    return { title, detail: uiText(lang, 'noTrackingDetailFinished') };
  }
  return { title, detail: uiText(lang, 'noTrackingDetailGeneric') };
}

export default function LiveTrackerRoute() {
  const { matchId } = useParams();
  const [searchParams] = useSearchParams();
  // The parent site frames this page with `?lang=<locale>`; keep every label
  // (events, notices, stats) in that locale instead of the old zh/en mix.
  const lang = normalizeLang(searchParams.get('lang'));
  const trackerRef = useRef<LiveTracker | null>(null);
  const wsClientRef = useRef<WebSocketClient | null>(null);
  const [state, setState] = useState<MatchState>(INITIAL_STATE);
  const [phase, setPhase] = useState<Phase>('loading');
  const [matchInfo, setMatchInfo] = useState<ApiMatchInfo | null>(null);

  // 用户队列流程: 订阅 /user/queue/live-tracker 后向 /app/live-tracker/subscribe 注册,
  // 服务端会先补发一条 snapshot=true 的累计快照(比分/时间/球位/队名),再推实时事件。
  // 公开广播 /topic/live-tracker/{matchId} 无快照且会与用户队列重复,故不用。
  const queueDest = '/user/queue/live-tracker';

  if (!trackerRef.current) {
    trackerRef.current = new LiveTracker([], setState, { mode: 'live', lang });
  }

  useEffect(() => {
    const t = trackerRef.current!;
    let cancelled = false;
    let received = false;
    let infoFound = false;
    let trackingExpected = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const infoAbort = new AbortController();

    const ws = new WebSocketClient(getWsUrl());
    wsClientRef.current = ws;

    const clearGraceTimer = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    };

    // Older backends send nothing for matches without tracking data, so
    // silence after subscribing is still the fallback signal.
    const armGraceTimer = () => {
      clearGraceTimer();
      graceTimer = setTimeout(() => {
        if (cancelled || received) return;
        setPhase(infoFound ? 'no-tracker' : 'error');
      }, SNAPSHOT_GRACE_MS);
    };

    ws.onMessage = (rawEvent: unknown) => {
      const message = rawEvent as WsMessage;
      // 服务端明确告知没有实时动画数据：立即切到静态看板，不用等超时。
      // 若已收到真实事件（noTracker 与首条事件存在竞态）则忽略该标记，
      // 实时事件优先。
      if (message?.noTracker === true) {
        clearGraceTimer();
        if (!received && !cancelled) {
          setPhase(infoFound ? 'no-tracker' : 'error');
        }
        return;
      }
      const events = adaptMessage(message);
      if (events.length === 0) return;
      received = true;
      clearGraceTimer();
      for (const ev of events) {
        t.addEvent(ev);
      }
      if (!cancelled) setPhase('live');
    };

    const connect = async () => {
      try {
        await ws.connect();
      } catch {
        clearGraceTimer();
        if (!cancelled) {
          // A known match without a tracker still has a usable static board;
          // a tracked match cannot render anything without the feed.
          setPhase(trackingExpected ? 'error' : infoFound ? 'no-tracker' : 'error');
        }
        return;
      }

      if (cancelled) return;
      ws.subscribe(queueDest);
      ws.send('/app/live-tracker/subscribe', { matchId });
      t.play();
    };

    void (async () => {
      const result = await fetchMatchInfo(matchId, infoAbort.signal, lang);
      if (cancelled) return;

      if (result.kind === 'not-found') {
        // Unknown ids can never produce a feed; don't open a subscription.
        if (!received) setPhase('not-found');
        return;
      }

      if (result.kind === 'found') {
        infoFound = true;
        setMatchInfo(result.match);
        applyMatchInfo(t, result.match);
        // tag9 marks tracker/animation coverage on the parent site. Missing or
        // false means the match exists but has no live tracking feed.
        trackingExpected = result.match.tag9 === true;
        if (!received) setPhase(trackingExpected ? 'connecting' : 'no-tracker');
      } else {
        // REST lookup failed. The feed is still worth trying: if it streams,
        // the page is live; otherwise the grace timer reports an error.
        if (!received) setPhase('connecting');
      }

      // Start the fallback clock now rather than after CONNECTED: a stuck
      // handshake would otherwise leave the loading overlay up forever.
      if (!received) armGraceTimer();
      await connect();
    })();

    return () => {
      cancelled = true;
      infoAbort.abort();
      clearGraceTimer();
      t.destroy();
      ws.send('/app/live-tracker/unsubscribe', { matchId });
      ws.unsubscribe(queueDest);
      ws.disconnect();
    };
  }, [queueDest, matchId]);

  const T = trackerRef.current!;

  if (phase === 'not-found') {
    return (
      <div className="screen-message">
        <div className="screen-message-icon" aria-hidden="true">?</div>
        <h1>{uiText(lang, 'matchNotFoundTitle')}</h1>
        <p>{uiText(lang, 'matchNotFoundDetail', { id: matchId ?? '' })}</p>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="screen-message">
        <div className="screen-message-icon" aria-hidden="true">!</div>
        <h1>{uiText(lang, 'feedErrorTitle')}</h1>
        <p>{uiText(lang, 'feedErrorDetail', { id: matchId ?? '' })}</p>
      </div>
    );
  }

  const notice = phase === 'no-tracker' ? trackingNotice(matchInfo, lang) : null;
  // Finished / scheduled / postponed / cancelled matches never play field
  // animations, even if the feed still delivers events for them.
  const staticView =
    phase === 'no-tracker' || (matchInfo !== null && !isMatchInProgress(matchInfo));

  return (
    <div className="app">
      <FieldView
        tracker={T}
        state={state}
        lang={lang}
        staticView={staticView}
        notice={
          notice && (
            <>
              <span className="field-notice-title">{notice.title}</span>
              <span className="field-notice-detail">{notice.detail}</span>
            </>
          )
        }
      />

      {(phase === 'loading' || phase === 'connecting') && (
        <Loading
          overlay
          label={phase === 'loading' ? uiText(lang, 'loadingMatch') : uiText(lang, 'connecting')}
          detail={`${matchId ?? ''}`}
        />
      )}
    </div>
  );
}

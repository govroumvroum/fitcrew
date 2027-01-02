"use client";

import { useMutation, useQuery } from "convex/react";
import Link from "next/link";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  MinusIcon,
  PlusIcon,
  TrophyIcon,
} from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button, PRESS } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { betweenRoundsOf, groupCircuits, roundsOf } from "@/lib/circuits";
import { formatShort } from "@/lib/dates";
import { PR_LABELS, TROPHY } from "@/lib/prs";
import { cn, formatNumber } from "@/lib/utils";
import { api } from "../../../convex/_generated/api";
import type { Doc, Id } from "../../../convex/_generated/dataModel";
import { ExerciseDemo, useExerciseDemos } from "./demo";
import {
  formatSet,
  isOpen,
  offeredDayIndex,
  rowsOf,
  seedSets,
  sessionSteps,
  workingValues,
} from "./prescription";
import { REST_OPTIONS, RestTimerBar, useRestOutro, useRestTimer } from "./rest-timer";

type Values = { weight: number; reps: number; seconds?: number };

/**
 * The timed set on the clock, and everything its end has to do — decided at the
 * tap that started it. Captured rather than read off the screen at zero, because
 * the user can page elsewhere while the corde tourne, and the rest and the page
 * turn belong to the set that was started, not the one in view.
 */
type Working = {
  setId: Id<"sets">;
  seconds: number;
  rest: number;
  tours: boolean;
  /** Occurrence to page to once it's validated; -1 = stay. */
  advanceTo: number;
};

const round = (n: number) => Math.round(n * 10) / 10;

/** French decimals in the load field: 82,5 is what's written on the plates here. */
const fmt = (n: number) => String(n).replace(".", ",");
const parseNum = (raw: string) => {
  const n = Number(raw.replace(",", ".").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

const SPRING = { type: "spring", duration: 0.3, bounce: 0 } as const;

/**
 * One list, used both to render the options and as `items` on the `<Select>`:
 * Base UI's `<SelectValue>` prints the value ("90"), not the option's text
 * ("90 s"), because the options live in a portal that isn't mounted while the
 * select is closed. An array, not a record — a record with numeric-looking keys
 * would sort "auto" after them.
 */
const REST_ITEMS = [
  { value: "auto", label: "Comme le programme" },
  ...REST_OPTIONS.map((seconds) => ({
    value: String(seconds),
    label: seconds < 60 ? `${seconds} s` : `${seconds / 60} min`,
  })),
];

export function Session({
  date,
  chosen,
}: {
  date: string;
  /** A day picked on /programme, straight from the URL (see `offeredDayIndex`). */
  chosen: { programme: string | null; jour: string | null };
}) {
  const data = useQuery(api.workouts.today, { date });
  // Every program, each with its own next day and its own prefill: the picker
  // below is one card per active one.
  const programs = useQuery(api.programs.list, { date });

  const router = useRouter();
  const finish = useMutation(api.workouts.finish);
  const cancel = useMutation(api.workouts.cancel);
  const reopen = useMutation(api.workouts.reopen);
  const logSet = useMutation(api.workouts.logSet).withOptimisticUpdate((store, args) => {
    // Check-off must feel instant with a phone on gym wifi.
    const current = store.getQuery(api.workouts.today, { date });
    if (!current) return;
    store.setQuery(
      api.workouts.today,
      { date },
      {
        ...current,
        sets: current.sets.map((set) =>
          set._id === args.setId
            ? {
                ...set,
                completed: args.completed,
                weight: args.weight,
                reps: args.reps,
                // Mirrors the mutation: absent means "leave it", not "clear it".
                ...(args.seconds !== undefined && { seconds: args.seconds }),
                // …and so does the pass: set, taken back, or cleared by a
                // validation.
                ...(args.skipped
                  ? { skipped: true }
                  : (args.completed || args.skipped === false) && { skipped: undefined }),
              }
            : set,
        ),
      },
    );
  });

  // Every check-off and correction goes through here: the optimistic tick makes
  // a failed write look like a saved one, then it reverts with nothing said. On
  // gym wifi that's the app losing the only data it exists to keep.
  const write = (args: {
    setId: Id<"sets">;
    completed: boolean;
    weight: number;
    reps: number;
    seconds?: number;
    skipped?: boolean;
  }) => {
    void logSet(args).catch(() =>
      toast.error(
        args.completed || args.skipped
          ? "Série pas enregistrée, réessaie."
          : "Correction pas enregistrée, réessaie.",
      ),
    );
  };

  const timer = useRestTimer();
  const outro = useRestOutro(timer);
  const reduce = useReducedMotion();
  // Unconditional (hook rules) and cheap: cached lookups, no GIF is fetched
  // until a sheet is actually opened.
  const demoUrlFor = useExerciseDemos(data?.day?.exercises.map((it) => it.name) ?? []);
  // Working weight/reps per exercise while the session runs; only written to a
  // set row when that set is checked off, so +/- taps cost nothing.
  const [edits, setEdits] = useState<Record<string, Values>>({});
  // Which exercise the pager shows. null = nobody has paged yet, so we open on
  // the first one with work left (reloading mid-séance must not land on a
  // finished exercise).
  const [pick, setPick] = useState<number | null>(null);
  const [rest, setRest] = useState<number | null>(null);
  // Which kind of rest is currently running. Captured at validation, because the
  // séance pages to the next exercise of the tour on that very tap — reading it
  // off the exercise on screen would rename a between-tours rest one frame after
  // it started.
  const [restingTours, setRestingTours] = useState(false);
  // A timed set's work runs on the same countdown as the rest — same deadline,
  // same drain, same cues — and validates itself at zero, then hands over to the
  // rest. Two instances rather than one switching modes: the rest's outro and
  // the work's end are different events, and they never overlap.
  const [working, setWorking] = useState<Working | null>(null);
  const completeWork = (target: Working, seconds: number) => {
    write({ setId: target.setId, completed: true, weight: 0, reps: 0, seconds });
    setWorking(null);
    setRestingTours(target.tours);
    timer.start(target.rest);
    if (target.advanceTo !== -1) setPick(target.advanceTo);
  };
  const work = useRestTimer(() => {
    if (working) completeWork(working, working.seconds);
  });
  // Work is on the clock: counting down or paused, and not yet validated.
  const workBusy = working !== null && work.endAt !== 0 && work.remaining > 0;
  // null = not typed in yet, so the field shows what's on the row — a reopened
  // séance keeps its notes, and `finish` overwrites them with the field's value.
  const [draft, setNotes] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (data === undefined || programs === undefined) return <Skeleton className="h-64 w-full" />;
  if (data === null) return <Empty>Profil en cours de création…</Empty>;

  const { day, workout, sets } = data;
  const notes = draft ?? workout?.notes ?? "";
  // Every program runs at once, so there is nothing to select: the ones not
  // archived are all startable, and each carries its own next day.
  const active = programs.filter((program) => program.status === "active");

  // Nothing running: pick a program. One card each, and no `day` to read —
  // `workouts.today` only knows a day once a séance has chosen one.
  if (!workout) {
    if (active.length === 0) {
      const none = programs.length === 0;
      return (
        <Empty>
          <h1 className="sr-only">Séance</h1>
          {none ? "Pas encore de programme." : "Aucun programme actif."}
          <Button asChild className="mt-4 h-14 w-full text-base active:scale-[0.97]">
            <Link href={none ? "/coach" : "/programme"}>
              {none ? "Passe voir le coach" : "Réactive un programme"}
            </Link>
          </Button>
        </Empty>
      );
    }
    return (
      <div className="flex flex-1 flex-col gap-6 p-4">
        {/* The cards carry the program names, so a visible page title would only
            repeat them. */}
        <h1 className="sr-only">Séance</h1>
        {/* The program a day was picked for comes first: that card is what the
            tap on /programme came here for. */}
        {[...active]
          .sort(
            (a, b) =>
              Number(b.lineageId === chosen.programme) - Number(a.lineageId === chosen.programme),
          )
          .map((program) => (
            <ProgramPick
              key={program.lineageId}
              date={date}
              program={program}
              chosen={chosen}
              open={active.length === 1}
            />
          ))}
        <History date={date} />
      </div>
    );
  }

  // Per *occurrence*: a circuit can run the same exercise twice in a day, and
  // those two occurrences have their own rows.
  const rowsFor = (exercise: { name: string; slot?: string }) => rowsOf(exercise, sets);

  // Keyed on the NAME, unlike the rows: the working load is a property of the
  // exercise's history, not of a slot or of a tour.
  const valuesFor = (name: string, repsSpec: string, durationSec?: number) =>
    edits[name] ?? workingValues(rowsOf({ name }, sets), repsSpec, durationSec);

  const done = sets.filter((set) => set.completed);
  const passed = sets.filter((set) => set.skipped).length;

  // Guard, not a state the app produces: `workouts.today` only hands back a
  // séance that has a program, and a program row is never deleted. It stays
  // because `day` is nullable and a blank screen would be worse.
  if (!day) {
    return (
      <div className="flex flex-1 flex-col gap-6 p-4">
        <Empty>Le programme de cette séance est introuvable.</Empty>
        <History date={date} />
      </div>
    );
  }

  if (workout.endedAt) {
    // Muscu ce matin, boxe ce soir: the récap must not be a dead end for the
    // programs still untouched today.
    const left = active.filter((program) => !program.trainedToday);
    return (
      <div className="flex flex-1 flex-col gap-5 p-4">
        <section className="slab flex flex-col gap-4">
          <div>
            <p className="eyebrow">
              Séance pliée{data.programName ? ` · ${data.programName}` : ""}
            </p>
            <h1 className="font-heading text-2xl font-bold sm:text-3xl">{day.name}</h1>
            <p className="text-sm text-muted-foreground">
              {done.length === 0
                ? passed > 0
                  ? `Tout passé, rien de coché (${passed} série${passed > 1 ? "s" : ""}). Repose-toi, on remet ça.`
                  : "Rien de coché. On ne juge pas, mais on ne compte pas non plus."
                : passed > 0
                  ? `À demain. ${passed} série${passed > 1 ? "s" : ""} passée${passed > 1 ? "s" : ""}, c'est noté aussi.`
                  : "À demain."}
            </p>
          </div>
          {/* One run of numbers split by hairlines, where three bordered tiles
              used to repeat the same rectangle three times. */}
          <div className="band grid-cols-3">
            <div>
              <div className="band-value">
                {Math.round((workout.endedAt - workout.startedAt) / 60000)}
                <small>min</small>
              </div>
              <div className="band-label">Durée</div>
            </div>
            <div>
              <div className="band-value">{done.length}</div>
              <div className="band-label">Séries</div>
            </div>
            <div>
              <div className="band-value">
                {formatNumber(done.reduce((sum, set) => sum + set.weight * set.reps, 0))}
                <small>kg</small>
              </div>
              <div className="band-label">Volume</div>
            </div>
          </div>
        </section>

        {/* Right under the slab, not with the CTAs at the bottom: a « Terminer »
            tapped by mistake shouldn't be undone from below the whole history. */}
        <Button
          variant="ghost"
          className="h-11 text-muted-foreground active:scale-[0.98]"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await reopen({ workoutId: workout._id });
              // Land on the first exercise with work left, not where we finished.
              setPick(null);
            } catch {
              toast.error("Séance pas reprise, réessaie.");
            } finally {
              setBusy(false);
            }
          }}
        >
          Reprendre la séance
        </Button>

        {data.prs.length > 0 ? (
          <section className="rounded-lg border bg-card/55 p-3.5">
            <p className="eyebrow">
              {data.prs.length > 1
                ? `${data.prs.length} records qui tombent`
                : "Un record qui tombe"}
            </p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              T&apos;as mis la barre plus haut. Littéralement.
            </p>
            <ul className="mt-2 divide-y text-sm">
              {/* The one flourish in the app: records land one after another
                  instead of the whole list appearing at once. Capped at 4
                  steps so a big day doesn't crawl; the CTAs below are outside
                  it and never wait. */}
              {data.prs.map((pr, i) => (
                <motion.li
                  key={pr._id}
                  className="flex min-h-11 items-center gap-3 py-2.5"
                  initial={{ opacity: 0, y: reduce ? 0 : 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ ...SPRING, delay: reduce ? 0 : Math.min(i, 3) * 0.1 }}
                >
                  <TrophyIcon className={TROPHY} />
                  <span className="min-w-0 flex-1 truncate">{pr.exerciseName}</span>
                  <Badge variant="secondary" className="shrink-0">
                    {PR_LABELS[pr.type].text}
                  </Badge>
                  <span className="shrink-0 font-semibold tabular-nums">
                    {pr.value} {PR_LABELS[pr.type].unit}
                  </span>
                </motion.li>
              ))}
            </ul>
          </section>
        ) : null}

        {/* What was actually fait, exercice par exercice — and tour par tour for
            a circuit, otherwise three lines of "0×12" say nothing about the
            order they were done in. Nothing unchecked shows up. */}
        {done.length > 0 ? (
          <section className="rounded-lg border bg-card/55 p-3.5">
            <p className="eyebrow">Le détail</p>
            <ul className="mt-1 divide-y text-sm">
              {groupCircuits(day.exercises).map((item) =>
                item.kind === "exercise" ? (
                  <RecapLine
                    key={item.key}
                    name={item.exercise.name}
                    rows={rowsFor(item.exercise)}
                  />
                ) : (
                  <li key={item.key} className="py-2.5">
                    <p className="eyebrow">
                      Circuit {item.label} — {roundsOf(item)} tours
                    </p>
                    <ul className="divide-y">
                      {item.exercises.map((exercise, i) => (
                        <RecapLine
                          key={exercise.slot ?? `${exercise.name}-${i}`}
                          name={exercise.name}
                          rows={rowsFor(exercise)}
                          tours
                        />
                      ))}
                    </ul>
                  </li>
                ),
              )}
            </ul>
          </section>
        ) : null}

        {workout.notes ? <p className="text-sm text-muted-foreground">{workout.notes}</p> : null}

        {left.length > 0 ? (
          <section className="flex flex-col gap-4">
            <p className="eyebrow">Il te reste</p>
            {left.map((program) => (
              <ProgramPick key={program.lineageId} date={date} program={program} chosen={chosen} />
            ))}
          </section>
        ) : null}

        {/* Looking back is exactly what you do once it's done — without this the
            history vanished for the rest of the day. No rotation here: the next
            séance isn't today's business. */}
        <History date={date} />
        {/* A finished session is a dead end otherwise: nothing left to tap. */}
        <div className="flex flex-col gap-2 pt-2">
          <Button asChild className="h-14 text-base active:scale-[0.97]">
            <Link href="/progres">Voir ma progression</Link>
          </Button>
          <Button asChild variant="ghost" className="h-12 active:scale-[0.98]">
            <Link href="/coach">Parler au coach</Link>
          </Button>
        </div>
      </div>
    );
  }

  // ── Live séance: one exercise at a time ──────────────────────────────────
  const exercises = day.exercises;
  // The day in performed order — one step per set row, circuits rotating
  // exercice 1 → 2 → 3 → tour suivant. Resuming is "first open step", so a
  // reload mid-circuit lands on the right tour and not on the first exercise.
  const steps = sessionSteps(exercises, sets);
  const firstOpen = steps.find((step) => isOpen(step.row));
  const current = Math.min(pick ?? firstOpen?.at ?? 0, exercises.length - 1);
  // First open step belonging to another occurrence — the next thing to do.
  const nextOpen = () => steps.find((s) => isOpen(s.row) && s.at !== current)?.at ?? -1;
  const exercise = exercises[current];
  const rows = rowsFor(exercise);
  // `at` rides along so a block can be matched back to the paged index.
  const blocks = groupCircuits(exercises.map((item, at) => ({ ...item, at })));
  const block = blocks.flatMap((candidate) =>
    candidate.kind === "circuit" && candidate.exercises.some((item) => item.at === current)
      ? [candidate]
      : [],
  )[0];
  // Timed = the prescription carries a duration. Then there's no load and no
  // reps to enter: the work timer runs `values.seconds` and logs it.
  const timed = exercise.durationSec !== undefined;
  const values = valuesFor(exercise.name, exercise.reps, exercise.durationSec);
  const seconds = values.seconds ?? exercise.durationSec ?? 0;
  const setValues = (next: Values) => setEdits((prev) => ({ ...prev, [exercise.name]: next }));
  // A tour ends on the block's LAST exercise: that's where the between-rounds
  // rest goes, everywhere else it's the plain rest before the next exercise.
  const betweenRounds =
    block && block.exercises.at(-1)?.at === current ? betweenRoundsOf(block) : 0;
  const restSeconds = rest ?? (betweenRounds > 0 ? betweenRounds : exercise.restSeconds);
  // No match (or not resolved yet) → no affordance at all.
  const demoUrl = demoUrlFor(exercise.name);
  const lastTime = data.prefill.find((p) => p.name === exercise.name);
  // The set the commit button will write. -1 when this exercise is done (every
  // set validated or passed).
  const nextAt = rows.findIndex(isOpen);
  const activeId = nextAt === -1 ? null : rows[nextAt]._id;
  // Tour of the row on screen; once bouclé it's the last one done. `round` is
  // missing on rows seeded before provenance existed — index + 1 is the same
  // number for a circuit, one set per tour.
  const shown = nextAt === -1 ? rows.at(-1) : rows[nextAt];
  const tour = shown ? (shown.round ?? shown.index + 1) : 1;

  // Nothing in the schema says an exercise is bodyweight, so the only honest
  // signal is the history: an exercise you've already loaded isn't a pull-up, so
  // 0 kg there is a slip on the way to the plate count. Never logged, or always
  // logged at 0, stays loggable — blocking tractions would be the worse bug.
  // A timed exercise has no load to forget.
  const zeroLoad = !timed && values.weight === 0 && (lastTime?.weight ?? 0) > 0;

  // Whether validating the set on screen should page away: a circuit rotates on
  // EVERY validated set — that's the tour — and a classic exercise only once this
  // set bouclé it. Read off the rows we already hold: the optimistic write lands
  // after the tap returns.
  const advance = () =>
    block || rows.filter(isOpen).length === 1 ? nextOpen() : -1;

  const validate = (row: Doc<"sets">) => {
    // The chips log too, so the gate lives here and not only on the dock button.
    if (zeroLoad) {
      toast.error("Mets la charge avant de valider.");
      return;
    }
    // A chip tapped mid-work logs by hand, and the clock that was running for it
    // has nothing left to validate.
    if (working) {
      work.stop();
      setWorking(null);
    }
    write({
      setId: row._id,
      completed: true,
      weight: values.weight,
      reps: values.reps,
      ...(timed && { seconds }),
    });
    navigator.vibrate?.(15);
    setRestingTours(betweenRounds > 0);
    timer.start(restSeconds);
  };

  // The tap that starts a timed set. It skips whatever rest is left — you're
  // going, so the rest is over — and silently: a skip never beeps.
  const startWork = (row: Doc<"sets">) => {
    timer.stop();
    work.start(seconds);
    setWorking({
      setId: row._id,
      seconds,
      rest: restSeconds,
      tours: betweenRounds > 0,
      advanceTo: advance(),
    });
  };

  // The bar's X stops the work without logging it: an abandoned set is an open
  // set, same as never starting it.
  const workTimer = {
    ...work,
    stop: () => {
      work.stop();
      setWorking(null);
    },
  };

  // « J'étais cuit » — pass the set on screen and move on, the same page turn a
  // validation makes. A running rest keeps running: it's recovery from the set
  // that WAS done, and the next set still wants it. No new rest either — a
  // passed set cost nothing to recover from. A timed set mid-work is dropped
  // unlogged, like the bar's X — but only if it IS the set being passed: the
  // work clock is séance-wide and keeps running while you page elsewhere, and
  // passing some other set must not throw that one away.
  const skip = (row: Doc<"sets">) => {
    const upcoming = advance();
    if (working?.setId === row._id) workTimer.stop();
    write({ setId: row._id, completed: false, weight: row.weight, reps: row.reps, skipped: true });
    if (upcoming !== -1) setPick(upcoming);
  };

  return (
    <div className="flex flex-1 flex-col">
      <div className="p-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            {/* One 11px row, where three lines of display face used to sit under
                it: mid-séance you know which séance you're in, so the header is
                orientation and the <h1> belongs on the exercise below. */}
            <p className="eyebrow">
              {data.programName ? `${data.programName} · ` : ""}
              {day.name} · démarrée à{" "}
              {new Date(workout.startedAt).toLocaleTimeString("fr-FR", {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <Badge variant="secondary" className="tabular-nums">
              {done.length}/{sets.length} séries
              {passed > 0 ? ` · ${passed} passée${passed > 1 ? "s" : ""}` : ""}
            </Badge>
            {/* Up here, not in the dock: a started séance you can't get rid of is
                a dead end, but the way out must not sit under the thumb that
                validates sets. Gone as soon as there's something to lose. */}
            {done.length === 0 ? (
              <Button
                variant="ghost"
                // No size override: a Button's own text-sm is already the scale's
                // body step, and 12px here was a step nothing else used.
                className="h-11 px-2 text-muted-foreground active:scale-[0.98]"
                disabled={busy}
                onClick={async () => {
                  // ponytail: native confirm. One irreversible tap in the whole
                  // app doesn't need a dialog component.
                  if (!window.confirm("Annuler la séance ? Rien ne sera gardé.")) return;
                  setBusy(true);
                  try {
                    await cancel({ workoutId: workout._id });
                    timer.stop();
                    workTimer.stop();
                    router.push("/");
                  } catch {
                    toast.error("Séance pas annulée, réessaie.");
                    setBusy(false);
                  }
                }}
              >
                Annuler la séance
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="grid gap-4 px-4 pb-[calc(10rem+var(--tab-bar))] md:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] md:items-start md:gap-5">
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              className="size-12 shrink-0 active:scale-[0.96]"
              disabled={current === 0}
              onClick={() => setPick(current - 1)}
              aria-label="Exercice précédent"
            >
              <ArrowLeftIcon />
            </Button>
            {/* One strip, not two. The header carried a per-set tick bar and this
                row a per-exercise dot pager: same thin rounded marks, same three
                colours, 40px apart, and mid-séance they read as one widget
                rendered twice. Merged: one tick per set of the whole séance, in
                order, grouped per exercise, and each group is the pager's tap
                target. The wide gap between groups is what makes them groups.

                Dots are 48px tall targets with a 4px mark inside: the mark is
                what you read, the button is what a thumb hits. */}
            <div className="flex min-w-0 flex-1 gap-1.5">
              {exercises.map((item, i) => {
                const itemRows = rowsFor(item);
                return (
                  <button
                    key={item.slot ?? `${item.name}-${i}`}
                    type="button"
                    className={cn(PRESS, "grid h-12 min-w-0 place-items-center active:scale-[0.9]")}
                    // Weighted by set count so every tick in the strip is the
                    // same width, whatever the exercise it belongs to.
                    style={{ flex: itemRows.length }}
                    aria-current={i === current}
                    aria-label={item.name}
                    onClick={() => setPick(i)}
                  >
                    <span className="flex w-full gap-px">
                      {itemRows.map((row) => (
                        <span
                          key={row._id}
                          className={cn(
                            "min-w-0 flex-1 rounded-full transition-colors",
                            i === current ? "h-1.5" : "h-1",
                            row.completed
                              ? "bg-chart-1"
                              : row.skipped
                                ? "bg-muted-foreground/35"
                                : row._id === activeId
                                  ? "bg-accent-text"
                                  : "bg-accent",
                          )}
                        />
                      ))}
                    </span>
                  </button>
                );
              })}
            </div>
            <Button
              variant="outline"
              className="size-12 shrink-0 active:scale-[0.96]"
              disabled={current === exercises.length - 1}
              onClick={() => setPick(current + 1)}
              aria-label="Exercice suivant"
            >
              <ArrowRightIcon />
            </Button>
          </div>

          {/* The active exercise is the screen's one dominant surface. */}
          <section className="slab flex flex-col gap-[1.125rem]">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="eyebrow">
                  {block
                    ? `Circuit ${block.label} · Tour ${tour}/${roundsOf(block)} · Exercice ${
                        block.exercises.findIndex((item) => item.at === current) + 1
                      }/${block.exercises.length}`
                    : `Exercice ${current + 1} sur ${exercises.length}`}
                </p>
                {/* The page's <h1> now that the day name is an eyebrow, and the
                    largest *text* on the screen — but ~3.6:1 under the load
                    numeral, which is what makes the hierarchy read on a squint. */}
                <h1 className="font-heading text-lg font-bold">{exercise.name}</h1>
                {/* No set count inside a circuit: "4 × 10" would read as four
                    straight séries when it's one set per tour. */}
                <p className="text-sm text-muted-foreground">
                  {block ? "" : `${exercise.sets} × `}
                  {exercise.reps} · repos {betweenRounds > 0 ? "entre tours " : ""}
                  {restSeconds} s
                </p>
              </div>
              {demoUrl ? <ExerciseDemo name={exercise.name} gifUrl={demoUrl} /> : null}
            </div>

            {exercise.notes ? (
              <p className="text-sm text-muted-foreground">{exercise.notes}</p>
            ) : null}

            <div className="flex flex-col gap-3">
              <p className="eyebrow">
                {nextAt === -1
                  ? `${closedLabel(rows, block ? "tour" : "série")} · exercice bouclé`
                  : block
                    ? `Tour ${tour} sur ${rows.length}`
                    : `Prochaine série · ${nextAt + 1} sur ${rows.length}`}
              </p>
              {timed ? (
                // The one number a timed set has, in the load's slot and at the
                // load's size. It's what the next « Lancer » runs, and how a
                // done set gets corrected: un-check its chip, fix this, re-check.
                // Steps of 5 s — nobody prescribes a 47 s plank.
                <LoadField
                  label="secondes"
                  ariaLabel="Durée en secondes"
                  mode="numeric"
                  size="clamp(3.5rem, 17vw, 5.25rem)"
                  value={seconds}
                  onChange={(next) =>
                    setValues({ ...values, seconds: Math.max(5, Math.round(next)) })
                  }
                  onStep={(sign) => setValues({ ...values, seconds: Math.max(5, seconds + sign * 5) })}
                />
              ) : (
                <>
                  <LoadField
                    label="kg"
                    ariaLabel="Charge en kilos"
                    mode="decimal"
                    size="clamp(3.5rem, 17vw, 5.25rem)"
                    value={values.weight}
                    onChange={(weight) =>
                      setValues({ ...values, weight: Math.max(0, round(weight)) })
                    }
                    onStep={(sign) =>
                      setValues({ ...values, weight: Math.max(0, round(values.weight + sign)) })
                    }
                  />
                  <LoadField
                    label="reps"
                    ariaLabel="Répétitions"
                    mode="numeric"
                    size="clamp(2.25rem, 10vw, 3.25rem)"
                    value={values.reps}
                    onChange={(reps) =>
                      setValues({ ...values, reps: Math.max(1, Math.round(reps)) })
                    }
                    onStep={(sign) =>
                      setValues({ ...values, reps: Math.max(1, values.reps + sign) })
                    }
                  />
                </>
              )}
              <p className="text-sm text-muted-foreground">
                {timed
                  ? lastTime?.seconds !== undefined
                    ? `La dernière fois : ${lastTime.seconds} s`
                    : "Première fois au chrono sur cet exercice."
                  : lastTime
                    ? `La dernière fois : ${fmt(lastTime.weight)} kg × ${lastTime.reps}`
                    : "Première fois sur cet exercice. On note la référence."}
              </p>
            </div>

            <div>
              <div className="mb-2 flex min-h-11 items-center justify-between gap-3">
                <p className="eyebrow">Séries</p>
                {/* Ghost and up here, away from the dock: passing a set is the
                    exception, and it must never sit where the thumb validates. */}
                {nextAt === -1 ? null : (
                  <Button
                    variant="ghost"
                    className="-mr-2 h-11 px-2 text-muted-foreground active:scale-[0.98]"
                    onClick={() => skip(rows[nextAt])}
                  >
                    Passer cette série
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {rows.map((row) => (
                  <SetChip
                    key={row._id}
                    row={row}
                    next={row._id === activeId}
                    onToggle={() => {
                      // Tapping a passed set takes the pass back: it's open
                      // again, and the séance's cursor returns to it.
                      if (row.skipped) {
                        write({
                          setId: row._id,
                          completed: false,
                          weight: row.weight,
                          reps: row.reps,
                          skipped: false,
                        });
                        return;
                      }
                      // Tapping a chip corrects a set: un-checking is a fix, so
                      // no rest and no buzz.
                      if (row.completed) {
                        // `seconds` isn't sent, so a timed set keeps its duration.
                        write({
                          setId: row._id,
                          completed: false,
                          weight: row.weight,
                          reps: row.reps,
                        });
                      } else {
                        validate(row);
                      }
                    }}
                  />
                ))}
              </div>
            </div>
          </section>
        </div>

        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-3 rounded-lg border bg-card/55 p-3.5">
            {/* Between two tours is a different rest from between two exercises,
                and the timer that runs after this set is the one named here. */}
            <span className="text-sm text-muted-foreground">
              {betweenRounds > 0 ? "Repos entre tours" : "Repos"}
            </span>
            <Select
              items={REST_ITEMS}
              value={rest === null ? "auto" : String(rest)}
              onValueChange={(value) => setRest(value === "auto" ? null : Number(value))}
            >
              <SelectTrigger className="h-12 flex-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {REST_ITEMS.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* What's left, in order — and a way to jump there. This is what the
              five stacked cards were actually for; the pager needs it back. */}
          <section className="rounded-lg border bg-card/55 p-3.5">
            <p className="eyebrow">Ce qui reste</p>
            <ul className="mt-1 divide-y">
              {exercises.map((item, i) => {
                const left = rowsFor(item).filter(isOpen).length;
                const unit = item.circuit ? "tour" : "série";
                return (
                  <li key={item.slot ?? `${item.name}-${i}`}>
                    <button
                      type="button"
                      onClick={() => setPick(i)}
                      className={cn(
                        PRESS,
                        "flex min-h-12 w-full items-center gap-3 py-2.5 text-left text-sm active:scale-[0.98]",
                        i === current ? "text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{item.name}</span>
                      <span className="shrink-0 text-sm tabular-nums">
                        {left === 0 ? "bouclé" : `${left} ${unit}${left > 1 ? "s" : ""}`}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* ponytail: native <details> instead of a collapsible component, and
              one notes field for the whole séance — the schema has no
              per-exercise notes field. */}
          <details className="group rounded-lg border bg-card/55 p-3.5">
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 text-sm font-medium marker:hidden">
              <ChevronDownIcon className="chevron" />
              Notes de séance
            </summary>
            <Textarea
              className="mt-2"
              rows={3}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Sensations, douleurs, ce qui a bien marché…"
            />
          </details>
        </div>
      </div>

      {/* The dock. Sticks above the tab bar, not under it: the page reserves
          --tab-bar at its bottom, so the clamped position matches this offset
          exactly. The rest bar takes it over the moment a set is validated. */}
      <div className="sticky bottom-[var(--tab-bar)] z-30 mt-auto space-y-2 border-t bg-background/95 px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur-md">
        {/* The slot keeps its height once the first rest has run, so the commit
            button never slides out from under a thumb when rest ends mid-set.
            Reserved from the first check-off rather than always, so a séance
            doesn't open with an empty 4rem band above the button. */}
        {timer.total > 0 || work.total > 0 ? (
          <div className="min-h-16">
            {/* The jarring part of the bar arriving is the reflow that shoves the
                commit button down 4rem, so it comes in with it rather than after.
                The outro's fade runs on a 1.5 s animation-delay and the hook
                unmounts once it's played.

                Work takes the slot while it runs. At zero the set validates and
                the rest starts in the same frame, so the slot goes straight from
                one bar to the other. */}
            {workBusy ? (
              <RestTimerBar
                kind="work"
                timer={workTimer}
                className="animate-in fade-in slide-in-from-bottom-1 duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:animate-none"
              />
            ) : outro.show ? (
              <RestTimerBar
                timer={timer}
                label={restingTours ? "Repos entre les tours" : undefined}
                className={
                  outro.tail
                    ? "animate-out fade-out delay-[1500ms] duration-[140ms] ease-out fill-mode-forwards motion-reduce:animate-none"
                    : "animate-in fade-in slide-in-from-bottom-1 duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:animate-none"
                }
              />
            ) : null}
          </div>
        ) : null}
        {/* The most-tapped element in the app, and it only had the base 1px dip
            over Tailwind's 150ms ease-in-out. The dip now comes from Button's
            base variant. */}
        <Button
          className="h-14 w-full text-base active:scale-[0.97]"
          disabled={!workBusy && ((nextAt === -1 && nextOpen() === -1) || zeroLoad)}
          onClick={() => {
            // Mid-work, the button ends the set early and logs what was actually
            // done — a plank that gave out at 42 s is a 42 s plank, not a 60.
            if (workBusy && working) {
              const elapsed = Math.max(1, work.total - work.remaining);
              work.stop();
              completeWork(working, elapsed);
              return;
            }
            if (nextAt === -1) {
              const upcoming = nextOpen();
              if (upcoming !== -1) setPick(upcoming);
              return;
            }
            // A timed set doesn't validate on the tap, it starts: the page turn
            // waits for the clock, and is decided now, in `startWork`.
            if (timed) {
              startWork(rows[nextAt]);
              return;
            }
            const upcoming = advance();
            validate(rows[nextAt]);
            if (upcoming !== -1) setPick(upcoming);
          }}
        >
          {workBusy
            ? `Valider maintenant · ${work.total - work.remaining} s`
            : nextAt === -1
              ? nextOpen() === -1
                ? passed > 0
                  ? "Plus rien à faire, termine la séance"
                  : "Tout est validé, termine la séance"
                : "Passer à l'exercice suivant"
              : zeroLoad
                ? "Mets la charge pour valider"
                : timed
                  ? `Lancer la série ${nextAt + 1} · ${seconds} s`
                  : `Valider la série ${nextAt + 1} · ${fmt(values.weight)} kg × ${values.reps}`}
        </Button>
        <Button
          variant="ghost"
          className="h-12 w-full active:scale-[0.98]"
          disabled={busy}
          onClick={async () => {
            // Finishing empty is permanent: a 0 série · 0 kg row in the history
            // and the program rotates to the next day anyway.
            if (
              done.length === 0 &&
              !window.confirm(
                "Rien de coché. Terminer quand même ? Ça écrit une séance à 0 kg dans ton historique.",
              )
            ) {
              return;
            }
            setBusy(true);
            try {
              await finish({ workoutId: workout._id, notes: notes.trim() || undefined });
              timer.stop();
              workTimer.stop();
              // Saved: drop the draft, or it follows into the next séance.
              setNotes(null);
            } catch {
              toast.error("Séance pas terminée, réessaie.");
            } finally {
              setBusy(false);
            }
          }}
        >
          Terminer la séance
        </Button>
      </div>
    </div>
  );
}

/**
 * "3 séries validées" · "2 tours validés, 1 passé" — how an exercise ended once
 * nothing is left open on it.
 */
function closedLabel(rows: Doc<"sets">[], unit: "série" | "tour") {
  const plural = (n: number) => (n > 1 ? "s" : "");
  const agree = unit === "série" ? "e" : "";
  const done = rows.filter((row) => row.completed).length;
  const passed = rows.filter((row) => row.skipped).length;
  const head = `${done} ${unit}${plural(done)} validé${agree}${plural(done)}`;
  return passed > 0 ? `${head}, ${passed} passé${agree}${plural(passed)}` : head;
}

/**
 * One line of the récap: the sets that were actually validated. Renders nothing
 * when none were — an exercise skipped is an exercise absent, not a zero.
 */
function RecapLine({
  name,
  rows,
  tours,
}: {
  name: string;
  rows: Doc<"sets">[];
  tours?: boolean;
}) {
  const done = rows.filter((row) => row.completed);
  if (done.length === 0) return null;
  return (
    // Two lines for a circuit, one for a classic exercise: four tours of
    // "T1 0×15" leave 390px nothing for the name, and « Abdomina… » is not a
    // récap. Same call History makes on its day names.
    <li className={cn("min-h-11 py-2.5", !tours && "flex items-center gap-3")}>
      <span className={cn("min-w-0 flex-1 truncate", tours && "block")}>{name}</span>
      <span className={cn("shrink-0 text-muted-foreground tabular-nums", tours && "block")}>
        {done
          .map(
            (row) =>
              // `round` is absent on rows seeded before provenance existed.
              `${tours ? `T${row.round ?? row.index + 1} ` : ""}${formatSet(row)}`,
          )
          .join(" · ")}
      </span>
    </li>
  );
}

type ProgramEntry = (typeof api.programs.list)["_returnType"][number];

/**
 * One startable program. There is no selection to make first — every active
 * program is live, so the screen shows them side by side and the tap IS the
 * choice.
 *
 * ponytail: nothing stops a second séance being started from another tab while
 * one runs here; the screen simply never offers it, because `workouts.today`
 * hands back the running séance and this card isn't rendered. `start` dedupes on
 * (date, program), so the worst case is resuming the same one.
 */
function ProgramPick({
  date,
  program,
  chosen,
  open,
}: {
  date: string;
  program: ProgramEntry;
  chosen: { programme: string | null; jour: string | null };
  open?: boolean;
}) {
  const start = useMutation(api.workouts.start);
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  // The proposed day, unless /programme sent another one for THIS program.
  const dayIndex = offeredDayIndex(chosen, program);
  const picked = dayIndex !== program.nextDayIndex;
  // `list` only prefills the proposed day; a picked one fetches its own, so it
  // doesn't open on 0 kg. Start waits for it.
  const pickedPrefill = useQuery(
    api.programs.dayPrefill,
    picked ? { programId: program.id, dayIndex } : "skip",
  );
  const prefill = picked ? pickedPrefill : program.prefill;
  const exercises = program.days[dayIndex]?.exercises ?? [];
  const total = exercises.reduce((sum, exercise) => sum + exercise.sets, 0);

  return (
    <section className="slab flex flex-col gap-4">
      <div>
        {/* The program is the eyebrow and the day is the heading: with two
            programs live, "Jour 2" alone doesn't say which séance this is. */}
        <p className="eyebrow">{program.name}</p>
        <h2 className="font-heading text-2xl font-bold sm:text-3xl">
          {program.days[dayIndex]?.name ?? "Prochaine séance"}
        </h2>
        <p className="text-sm text-muted-foreground">
          {exercises.length} exercice{exercises.length > 1 ? "s" : ""} ·{" "}
          <span className="tabular-nums">{total}</span> série{total > 1 ? "s" : ""}
        </p>
      </div>

      {/* ponytail: native <details>, like everywhere else here. Open when it's
          the only program — with several, the whole prescription of each is a
          wall before the first button. */}
      {picked ? (
        <div className="-mt-2 flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
          <span>
            À la place du jour <span className="tabular-nums">{program.nextDayIndex + 1}</span>.
          </span>
          <Link
            href="/seance"
            replace
            className="inline-flex min-h-11 items-center font-medium text-foreground underline underline-offset-4"
          >
            Revenir au jour proposé
          </Link>
        </div>
      ) : null}

      <details open={open || picked} className="group">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium marker:hidden">
          <ChevronDownIcon className="chevron" />
          Le détail
        </summary>
        <ul className="divide-y text-sm">
          {/* A circuit reads as one block: its exercises are done in order, one
              set per tour, so a per-exercise "4 × 10" would be four séries. */}
          {groupCircuits(exercises).map((block) =>
            block.kind === "exercise" ? (
              <li key={block.key} className="flex min-h-11 items-center gap-3 py-2.5">
                <span className="min-w-0 flex-1 truncate">{block.exercise.name}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {block.exercise.sets} × {block.exercise.reps}
                </span>
              </li>
            ) : (
              <li key={block.key} className="py-2.5">
                <p className="eyebrow">
                  Circuit {block.label} — {roundsOf(block)} tours
                </p>
                <ul className="divide-y">
                  {block.exercises.map((exercise, i) => (
                    <li
                      key={exercise.slot ?? `${exercise.name}-${i}`}
                      className="flex min-h-11 items-center gap-3"
                    >
                      <span className="min-w-0 flex-1 truncate">{exercise.name}</span>
                      <span className="shrink-0 text-muted-foreground tabular-nums">
                        {exercise.reps}
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ),
          )}
        </ul>
      </details>

      {/* Red on every card, not just the first: the programs are equals and
          there is no selection, so ranking one of them would be a lie. Each slab
          is its own surface and carries its own commit — what the app rations is
          two red buttons competing inside ONE surface. */}
      <Button
        className="h-14 w-full text-base active:scale-[0.97]"
        disabled={busy || exercises.length === 0 || prefill === undefined}
        onClick={async () => {
          if (prefill === undefined) return;
          setBusy(true);
          try {
            await start({
              date,
              programId: program.id,
              // Only a picked day is sent: the proposed one stays the server's
              // call, exactly as before.
              ...(picked && { dayIndex }),
              sets: seedSets(exercises, prefill),
            });
            // The choice is spent: drop it from the URL so this tab, left open
            // until tomorrow, offers the rotation's day again.
            if (picked) router.replace("/seance");
          } catch {
            toast.error("Séance pas démarrée, réessaie.");
          } finally {
            setBusy(false);
          }
        }}
      >
        C&apos;est parti
      </Button>
    </section>
  );
}

/**
 * Its own subscription, and never mounted during a live session: that screen
 * resubscribes `today` on every check-off and must not drag the history along.
 */
function History({ date }: { date: string }) {
  const data = useQuery(api.workouts.history, { date });
  if (!data) return null;

  // No "À suivre" list here any more: with programs running in parallel there is
  // no single rotation to project, and each program's own next day is on its
  // card up the screen.
  return (
    <>
      {data.past.length > 0 ? (
        <section className="space-y-2">
          <p className="eyebrow">Déjà fait</p>
          <ul className="divide-y border-t">
            {data.past.map((session) => (
              <li key={session.id}>
                {/* ponytail: native <details>, same reason as the notes field —
                    one expandable row doesn't need a component. */}
                <details className="group">
                  {/* Two lines, not one: the day names are long enough
                      ("Jour 1 — Haut du corps et puissance (…)") that putting the
                      volume on the same row truncates them to "Jour 1 — H…". */}
                  <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 py-3 text-sm marker:hidden">
                    <ChevronDownIcon className="chevron" />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        {/* shrink-0: "jeu. 30 juil." wrapped to two lines. */}
                        <span className="shrink-0 tabular-nums">{formatShort(session.date)}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">
                          {session.dayName ??
                            session.programName ??
                            (session.imported ? "Importée" : "Séance")}
                        </span>
                        {session.pr ? <TrophyIcon className={TROPHY} /> : null}
                      </span>
                      {/* Which program the séance belonged to: with a muscu and a
                          boxe program running at once, "Jour 2" alone is ambiguous.
                          Only when the day name already took the line above. */}
                      <span className="block text-muted-foreground">
                        {session.dayName && session.programName
                          ? `${session.programName} · `
                          : null}
                        <span className="tabular-nums">
                          {session.sets} séries · {formatNumber(session.volume)} kg
                        </span>
                      </span>
                    </span>
                  </summary>
                  {/* pl-6 = chevron + gap: the detail lines up with the day name
                      above it, not with the chevron. */}
                  <ul className="pb-3 pl-6 text-sm text-muted-foreground">
                    {session.exercises.length === 0 ? (
                      <li>Rien de coché ce jour-là.</li>
                    ) : (
                      session.exercises.map((exercise) => (
                        <li key={exercise.name} className="flex gap-3 py-0.5">
                          <span className="min-w-0 truncate">{exercise.name}</span>
                          <span className="ml-auto shrink-0 tabular-nums">
                            {exercise.sets.map(formatSet).join(" · ")}
                          </span>
                        </li>
                      ))
                    )}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="p-6 text-center text-muted-foreground">{children}</div>;
}

/**
 * The load field: the number IS the input, at 72px, flanked by 48px steppers.
 *
 * Display face, not the body face. Big Shoulders has no tabular figures, but
 * this numeral is centred inside a fixed grid track — the steppers sit in their
 * own tracks and cannot be pushed sideways however wide the digits get, which is
 * the same reason `.hero-num` keeps the display face. A ticking clock next to
 * buttons in the same flex row is the case that needs boxed digits; this isn't.
 *
 * Uncontrolled and keyed on the committed value: React's onChange fires per
 * keystroke, which would parse "82," to 82 and fight the typist. Committing on
 * blur is the native `change` semantics the prototype uses, and the key remounts
 * the field when a stepper tap changes the value under it.
 */
function LoadField({
  label,
  ariaLabel,
  mode,
  size,
  value,
  onChange,
  onStep,
}: {
  label: string;
  ariaLabel: string;
  mode: "decimal" | "numeric";
  size: string;
  value: number;
  onChange: (value: number) => void;
  onStep: (sign: 1 | -1) => void;
}) {
  return (
    <div className="grid grid-cols-[3rem_minmax(0,1fr)_3rem] items-center gap-2">
      <Button
        variant="outline"
        className="size-12 active:scale-[0.96]"
        onClick={() => onStep(-1)}
        aria-label={`Moins ${label}`}
      >
        <MinusIcon />
      </Button>
      <div className="min-w-0 text-center">
        <input
          key={value}
          type="text"
          inputMode={mode}
          defaultValue={fmt(value)}
          aria-label={ariaLabel}
          // Retyping a weight beats arrowing to the end of it.
          onFocus={(event) => event.currentTarget.select()}
          onBlur={(event) => onChange(parseNum(event.currentTarget.value))}
          className="w-full min-w-0 border-0 bg-transparent p-0 text-center font-display font-extrabold leading-none tracking-[-0.005em] outline-none focus:text-accent-text"
          style={{ fontSize: size }}
        />
        <div className="eyebrow">{label}</div>
      </div>
      <Button
        variant="outline"
        className="size-12 active:scale-[0.96]"
        onClick={() => onStep(1)}
        aria-label={`Plus ${label}`}
      >
        <PlusIcon />
      </Button>
    </div>
  );
}

/**
 * A validated set is recorded data, not an action, so it takes the chart hue the
 * streak bars use and leaves the saturated commit red to the dock button. The
 * next one up is outlined in the readable red instead.
 */
function SetChip({
  row,
  next,
  onToggle,
}: {
  row: Doc<"sets">;
  next: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      variant="outline"
      className={cn(
        "h-12 min-w-16 flex-col gap-0 px-3",
        // A tint, not a fill. Measured in APCA over --card: a saturated chart-1
        // ground can't carry both lines — near-black reached Lc 43 and near-white
        // -60, and the 10px weight line at opacity-80 fell to -45, all under the
        // 60 label floor. At /20 the two lines sit at -98 and -72. The check glyph
        // keeps the hue, so "done" still reads chromatically.
        // pointer-fine:, not bare hover:: this is a touch-first PWA, and an
        // ungated hover state stays lit under the finger after every tap.
        row.completed && "border-chart-1/70 bg-chart-1/20 pointer-fine:hover:bg-chart-1/30",
        // Passed: neither the done tint nor an open chip — dashed and dimmed, the
        // number struck through. A tap takes the pass back.
        row.skipped && "border-dashed text-muted-foreground",
        next && "border-accent-text",
        // Only the check-off dips: un-checking is a correction, not an achievement.
        !row.completed && "active:scale-[0.96]",
      )}
      onClick={onToggle}
      aria-pressed={row.completed}
      aria-label={`Série ${row.index + 1}${row.skipped ? ", passée" : ""}`}
    >
      <span className="flex items-center gap-1 text-sm font-semibold">
        {/* Always in the flow: mounting the check on validation shoved the set
            number 20px sideways, a hundred times a séance. */}
        <CheckIcon className={row.completed ? "text-chart-1" : "invisible"} />
        <span className={cn(row.skipped && "line-through")}>{row.index + 1}</span>
      </span>
      <span className="text-[10px] opacity-80 tabular-nums">
        {row.completed ? formatSet(row) : row.skipped ? "passée" : "—"}
      </span>
    </Button>
  );
}

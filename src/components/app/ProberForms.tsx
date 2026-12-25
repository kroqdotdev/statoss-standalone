"use client";

import { useId, useState } from "react";
import type { ActionState } from "@/app/app/actions";
import {
  removeProberAction,
  renameProberAction,
  setProberRegionAction,
  startFlyProberAction,
  stopFlyProberAction,
} from "@/app/app/probers/actions";
import { CopyButton } from "./CopyButton";
import { FormMessage } from "./FormMessage";
import { useFormAction } from "./useFormAction";

/** One prober's settings, under its row: its name, its region, and away. */
export function ProberEdit({
  name,
  label,
  region,
  regions,
  fly,
  canStop,
}: {
  name: string;
  /** What it is called now, or empty for its own name. */
  label: string;
  /** Its region as it was given: "Europe", "Office". */
  region: string;
  /** The regions there are, by name, to pick from. */
  regions: string[];
  /** Started from here on Fly.io, with its machine still there. */
  fly: boolean;
  /** Whether Fly.io can be reached from here (FLY_API_TOKEN). */
  canStop: boolean;
}) {
  const id = useId();
  const [renamed, rename, renaming] = useFormAction<ActionState>(
    renameProberAction,
    {},
  );
  const [moved, move, moving] = useFormAction<ActionState>(
    setProberRegionAction,
    {},
  );
  const [removed, remove, removing] = useFormAction<ActionState>(
    fly ? stopFlyProberAction : removeProberAction,
    {},
  );
  const [asking, setAsking] = useState(false);
  return (
    <div className="mt-3 grid gap-4 sm:grid-cols-2">
      <form onSubmit={rename} className="space-y-2">
        <input type="hidden" name="name" value={name} />
        <label htmlFor={`${id}-label`} className="block text-[13.5px]">
          Name shown
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id={`${id}-label`}
            name="label"
            defaultValue={label}
            maxLength={80}
            placeholder={name}
            className="field max-w-[16rem]"
          />
          <button
            type="submit"
            disabled={renaming}
            className="btn-secondary btn-sm"
          >
            {renaming ? "Saving" : "Save"}
          </button>
        </div>
        <FormMessage state={renamed} />
      </form>
      <form onSubmit={move} className="space-y-2">
        <input type="hidden" name="name" value={name} />
        <label htmlFor={`${id}-region`} className="block text-[13.5px]">
          Region
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id={`${id}-region`}
            name="region"
            defaultValue={region}
            maxLength={60}
            list={`${id}-regions`}
            className="field max-w-[16rem]"
          />
          <datalist id={`${id}-regions`}>
            {regions.map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>
          <button
            type="submit"
            disabled={moving}
            className="btn-secondary btn-sm"
          >
            {moving ? "Saving" : "Save"}
          </button>
        </div>
        <FormMessage state={moved} />
      </form>
      <form onSubmit={remove} className="space-y-2 sm:col-span-2">
        <input type="hidden" name="name" value={name} />
        {asking ? (
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-muted text-[13.5px]">
              {fly
                ? `Stop ${name}? Its machine on Fly.io is destroyed.`
                : `Remove ${name}? Its checks keep its name. If it still runs, it comes back when it next polls.`}
            </span>
            <button
              type="submit"
              disabled={removing || (fly && !canStop)}
              className="btn-danger btn-sm"
            >
              {removing ? "Working" : fly ? "Yes, stop it" : "Yes, remove it"}
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() => setAsking(false)}
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={fly && !canStop}
            onClick={() => setAsking(true)}
          >
            {fly ? "Stop on Fly.io" : "Remove"}
          </button>
        )}
        {fly && !canStop && (
          <p className="text-muted text-[13.5px]">
            Set FLY_API_TOKEN again to stop it from here, or remove its machine
            on Fly.io.
          </p>
        )}
        <FormMessage state={removed} />
      </form>
    </div>
  );
}

const HIDDEN = "••••••••••••";

type Way = "docker" | "node" | "fly";

/** The commands, with the secret in them or hidden. */
function commands(
  way: Way,
  input: { url: string; secret: string; image: string; code: string },
): string {
  const { url, secret, image, code } = input;
  switch (way) {
    case "docker":
      return [
        "docker run -d --name statoss-prober --restart unless-stopped \\",
        `  -e STATOSS_URL=${url} \\`,
        `  -e PROBER_SECRET=${secret} \\`,
        "  -e PROBER_NAME=office \\",
        '  -e PROBER_REGION="Office" \\',
        '  -e PROBER_LABEL="Head office" \\',
        `  ${image}`,
      ].join("\n");
    case "node":
      return [
        "git clone --depth 1 https://github.com/kroqdotdev/statoss-standalone",
        "cd statoss-standalone/prober",
        `STATOSS_URL=${url} \\`,
        `PROBER_SECRET=${secret} \\`,
        "PROBER_NAME=office \\",
        'PROBER_REGION="Office" \\',
        "node prober.mjs",
      ].join("\n");
    case "fly":
      return [
        "fly apps create my-statoss-probers",
        `fly machine run ${image} \\`,
        "  --app my-statoss-probers \\",
        `  --region ${code} \\`,
        "  --vm-size shared-cpu-1x --vm-memory 256 --restart always \\",
        `  --env STATOSS_URL=${url} \\`,
        `  --env PROBER_SECRET=${secret}`,
      ].join("\n");
  }
}

const WAYS: Array<{ way: Way; label: string; note: string }> = [
  {
    way: "docker",
    label: "Docker",
    note: "On any box with Docker. Name it, and say which region it is in; a region can be any name.",
  },
  {
    way: "node",
    label: "Node",
    note: "On any box with Node 22 or newer. The prober needs nothing beyond Node; ping checks also need the system's ping command.",
  },
  {
    way: "fly",
    label: "Fly.io",
    note: "A small machine in any of Fly.io's regions. It is named after its region code and finds its region and place by it.",
  },
];

/**
 * How to add a prober: the commands with this server's address and its
 * prober secret, which stays hidden until shown; and with a Fly.io token,
 * a button that starts one there.
 */
export function AddProber({
  url,
  secret,
  image,
  flyRegions,
  flyReady,
  flyApp,
}: {
  url: string;
  secret: string;
  image: string;
  flyRegions: Array<{ code: string; label: string }>;
  /** Whether FLY_API_TOKEN is set, so the button can start one. */
  flyReady: boolean;
  flyApp: string;
}) {
  const id = useId();
  const [way, setWay] = useState<Way>("docker");
  const [shown, setShown] = useState(false);
  const [code, setCode] = useState(flyRegions[0]?.code ?? "ams");
  const [started, start, starting] = useFormAction<ActionState>(
    startFlyProberAction,
    {},
  );
  const note = WAYS.find((w) => w.way === way)?.note ?? "";
  const full = commands(way, { url, secret, image, code });
  const visible = commands(way, {
    url,
    secret: shown ? secret : HIDDEN,
    image,
    code,
  });
  return (
    <div className="space-y-6">
      <div>
        <div
          role="radiogroup"
          aria-label="How to run it"
          className="flex flex-wrap gap-2"
        >
          {WAYS.map((w) => (
            <button
              key={w.way}
              type="button"
              role="radio"
              aria-checked={way === w.way}
              onClick={() => setWay(w.way)}
              className={
                way === w.way ? "btn-primary btn-sm" : "btn-secondary btn-sm"
              }
            >
              {w.label}
            </button>
          ))}
        </div>
        <p className="text-muted mt-3 text-[14px] text-pretty">{note}</p>
        {way === "fly" && (
          <label className="mt-3 flex flex-wrap items-center gap-2 text-[14px]">
            Region
            <select
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className="field max-w-[18rem]"
            >
              {flyRegions.map((r) => (
                <option key={r.code} value={r.code}>
                  {r.label} ({r.code})
                </option>
              ))}
            </select>
          </label>
        )}
        <pre className="sheet mt-3 overflow-x-auto px-4 py-3 font-mono text-[12.5px] leading-relaxed">
          {visible}
        </pre>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <CopyButton
            text={full}
            label="Copy"
            name={`Copy the ${way} command`}
          />
          <button
            type="button"
            className="btn-ghost btn-sm"
            aria-pressed={shown}
            onClick={() => setShown(!shown)}
          >
            {shown ? "Hide the secret" : "Show the secret"}
          </button>
          <span className="text-muted text-[13px]">
            The copy holds the secret. Anyone with it can take checks from this
            server.
          </span>
        </div>
      </div>

      <div className="border-rule border-t pt-6">
        <h3 className="font-medium">Start one on Fly.io from here</h3>
        {flyReady ? (
          <form onSubmit={start} className="mt-2 space-y-2">
            <p className="text-muted text-[14px] text-pretty">
              Makes a shared-cpu-1x machine with 256 MB in the app{" "}
              <code className="font-mono text-[13px]">{flyApp}</code>, which is
              made first when it is not there. Fly.io bills it until you stop it
              here.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={`${id}-fly`} className="text-[14px]">
                Region
              </label>
              <select
                id={`${id}-fly`}
                name="region"
                defaultValue={flyRegions[0]?.code}
                className="field max-w-[18rem]"
              >
                {flyRegions.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.label} ({r.code})
                  </option>
                ))}
              </select>
              <button
                type="submit"
                disabled={starting}
                className="btn-primary btn-sm"
              >
                {starting ? "Starting" : "Start"}
              </button>
            </div>
            <FormMessage state={started} />
          </form>
        ) : (
          <div className="text-muted mt-2 space-y-2 text-[14px] text-pretty">
            <p>
              With a Fly.io token this screen can start and stop probers for
              you. Make one with flyctl, put it in this server&apos;s
              environment as FLY_API_TOKEN, and restart it:
            </p>
            <pre className="sheet overflow-x-auto px-4 py-3 font-mono text-[12.5px]">
              fly tokens create org --name statoss
            </pre>
            <p>
              FLY_ORG names the organization when it is not your personal one,
              and FLY_PROBER_APP the app the probers go in.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

"use client";

import type { ChartMarker } from "@/components/app/charts/ChartMarkers";
import { VolumeChart } from "@/components/app/charts/VolumeChart";
import type { LogLevelLike } from "@/lib/log-query";
import {
  LEVEL_NAMES,
  LEVEL_ORDER,
  levelColor,
  type Params,
} from "@/lib/logs-view";
import type { VolumeData } from "@/lib/volume";

/** Lines over time by severity range, the highest range on top. */

const SERIES = LEVEL_ORDER.map((l: LogLevelLike) => ({
  key: l,
  label: LEVEL_NAMES[l],
  color: levelColor(l),
  like: l,
}));

const LINES = { one: "line", many: "lines" };

export function LogVolumeChart({
  volume,
  path,
  params,
  now,
  height = 140,
  searched,
  markers,
}: {
  volume: VolumeData;
  /** The Logs address of the page's scope, which a drag opens. */
  path: string;
  params: Params;
  now: number;
  /** The plot's height: lower than an overview's chart, above the lines. */
  height?: number;
  /** The volume is a search's answer: none says nothing matches. */
  searched?: boolean;
  /** The deploys in the time shown. */
  markers?: ChartMarker[];
}) {
  return (
    <VolumeChart
      volume={volume}
      series={SERIES}
      path={path}
      params={params}
      now={now}
      noun={LINES}
      height={height}
      searched={searched}
      markers={markers}
    />
  );
}

import type { Db } from "@/db";
import type { App } from "@/db/schema";
import { environmentsOf } from "./apps";
import {
  CONFIRM_MAX,
  defaultLogRuleInput,
  logRuleEnvironments,
  RECOVER_MAX,
  THRESHOLD_MAX,
  WINDOW_MAX,
  WINDOW_MIN,
  type LogRuleView,
} from "./log-alerts";
import { QUERY_MAX } from "./log-query";
import { rulePageStart } from "./rule-page";
import { routingFormProps } from "./rule-views";

/**
 * What the log alert rule form shows: the rule's values, or a new rule's
 * with the search it was opened with, and the choices it offers.
 */
export function logRuleFormProps(
  db: Db,
  teamId: string,
  a: App,
  view: LogRuleView | null,
  query = "",
) {
  const rule = view?.rule;
  const source = view?.source;
  const shared = routingFormProps(db, teamId, a, source);
  const start = defaultLogRuleInput(
    rulePageStart(db, a, shared.pages),
    query.slice(0, QUERY_MAX),
  );
  return {
    appId: a.id,
    ruleId: rule?.id ?? null,
    values: {
      name: source?.name ?? start.name,
      pageId: source?.pageId ?? start.pageId,
      enabled: rule?.enabled ?? start.enabled,
      query: rule?.query ?? start.query,
      kind: rule?.kind ?? start.kind,
      threshold: rule?.threshold ?? start.threshold,
      windowMinutes: rule?.windowMinutes ?? start.windowMinutes,
      confirmMinutes: rule?.confirmMinutes ?? start.confirmMinutes,
      recoverMinutes: rule?.recoverMinutes ?? start.recoverMinutes,
      environments: (rule ? logRuleEnvironments(rule) : []).join(", "),
    },
    limits: {
      queryMax: QUERY_MAX,
      thresholdMax: THRESHOLD_MAX,
      windowMin: WINDOW_MIN,
      windowMax: WINDOW_MAX,
      confirmMax: CONFIRM_MAX,
      recoverMax: RECOVER_MAX,
    },
    ...shared,
    environments: environmentsOf(db, [a.id]),
  };
}

export type LogRuleFormProps = ReturnType<typeof logRuleFormProps>;

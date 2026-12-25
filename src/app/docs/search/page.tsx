import type { Metadata } from "next";
import { Doc } from "@/components/docs/Doc";
import { ISSUE_REGEXES_MAX, IS_FLAGS } from "@/lib/issues";
import { FIELDS_MAX } from "@/lib/schema-sql";
import { QUERY_MAX, REGEX_MAX, TERMS_MAX, VALUE_MAX } from "@/lib/search-query";

export const metadata: Metadata = {
  title: "Search language for issues, explore and logs",
  description:
    "The one search language of Issues, Events and Logs: words, phrases, regular expressions, fields, wildcards, lists, comparisons and Sentry's terms.",
  alternates: { canonical: "/docs/search" },
};

/** The language, as src/lib/search-query.ts reads it. */
const TERMS: Array<[string, string]> = [
  ["timeout", "holds the word, any case"],
  ['"connection reset"', "holds the phrase"],
  [
    "/time(d)? ?out/, /timeout/i",
    "matches the regular expression (RE2); i ignores case",
  ],
  ["key:value", "the field or attribute is the value"],
  ['key:"two words"', "the value as written, spaces and stars included"],
  [
    "key:pay*, key:*-rc, key:*users*",
    "starts with, ends with, or holds the value",
  ],
  ["key:[a, b]", "is either value"],
  ["key:>500, key:<=0.5", "reads as a number past it"],
  ["has:key", "has the field or attribute"],
  [
    "level:error, level:>=warn, level:17",
    "at a level, from one up or down, or at a severity from 1 to 24",
  ],
  ["-term, !key:value", "without it"],
  ["a OR b", "with either"],
];

/** What each area reads a term against. */
const AREAS: Array<[string, string, string, string]> = [
  [
    "Words and phrases",
    "The title and culprit",
    "The title, culprit and message",
    "The body",
  ],
  [
    "/regex/",
    `The title or culprit of the issue's events; ${ISSUE_REGEXES_MAX} at most`,
    "The title, culprit and message",
    "The body; key:/regex/ an attribute",
  ],
  [
    "key:value and its forms",
    "A field of the apps' schemas, on one event",
    "A field of the apps' schemas",
    "An attribute, or service, env, release, source, trace or span",
  ],
  [
    "level:",
    "The app's level by key or label; >= and numbers by severity",
    "The app's level by key or label; >= and numbers by severity",
    "OpenTelemetry's ranges by word, or an app's own level by name",
  ],
  ["category:", "By key or label", "By key or label", "An attribute"],
  [
    "is:, assigned:, priority:, age:, firstSeen:, lastSeen:, times_seen:",
    "The issue",
    "Refused",
    "Attributes",
  ],
  ["pattern:", "Refused", "Refused", "A pattern by its number"],
];

export default function SearchDoc() {
  return (
    <Doc
      title="Search language"
      lede="Issues, Events and Logs read one search language."
      toc={[
        { id: "terms", label: "Terms" },
        { id: "areas", label: "Where each term reads" },
        { id: "issues", label: "Issues" },
        { id: "refused", label: "Refused terms" },
        { id: "limits", label: "Limits" },
      ]}
    >
      <section>
        <h2 id="terms">Terms</h2>
        <p>
          Terms are joined by AND. Apps, environment and time come from the
          filter bar.
        </p>
        <table>
          <thead>
            <tr>
              <th>Write</th>
              <th>Finds what</th>
            </tr>
          </thead>
          <tbody>
            {TERMS.map(([write, finds]) => (
              <tr key={write}>
                <td>
                  <code>{write}</code>
                </td>
                <td>{finds}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          A key no chosen app has as a field is searched as words in Issues and
          Events. A value in slashes, such as <code>route:/api/</code>, is a
          path there, as in Sentry; in Logs it is a regular expression.
        </p>
        <p>
          The same search reads the same way in the dashboard, saved views,
          widgets, alerts, the API and the MCP.
        </p>
      </section>

      <section>
        <h2 id="areas">Where each term reads</h2>
        <table>
          <thead>
            <tr>
              <th>Term</th>
              <th>Issues</th>
              <th>Events</th>
              <th>Logs</th>
            </tr>
          </thead>
          <tbody>
            {AREAS.map(([term, issues, explore, logs]) => (
              <tr key={term}>
                <td>
                  <code>{term}</code>
                </td>
                <td>{issues}</td>
                <td>{explore}</td>
                <td>{logs}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2 id="issues">Issues</h2>
        <ul>
          <li>
            <code>is:</code> takes{" "}
            {IS_FLAGS.map((f, i) => (
              <span key={f}>
                {i > 0 && (i === IS_FLAGS.length - 1 ? " or " : ", ")}
                <code>{f}</code>
              </span>
            ))}
            . It narrows the tab, so <code>is:resolved</code> finds nothing on
            Unresolved.
          </li>
          <li>
            <code>assigned:me</code>, <code>assigned:none</code> or a
            person&apos;s id; <code>priority:high</code>, <code>medium</code> or{" "}
            <code>low</code>.
          </li>
          <li>
            <code>age:-24h</code> first seen in the last 24 hours,{" "}
            <code>age:+7d</code> longer ago; <code>firstSeen:</code> and{" "}
            <code>lastSeen:</code> the same, or <code>&gt;2026-10-01</code>.
            Units are m, h, d and w.
          </li>
          <li>
            <code>times_seen:&gt;100</code> counts events since the issue was
            made.
          </li>
          <li>
            Fields hold on one event together. An OR between a field and an
            issue&apos;s own term is refused.
          </li>
        </ul>
      </section>

      <section>
        <h2 id="refused">Refused terms</h2>
        <p>
          A term an area cannot honour is refused with one line saying why, and
          nothing is searched; no term is left out quietly. The API answers 400
          with that line.
        </p>
      </section>

      <section>
        <h2 id="limits">Limits</h2>
        <ul>
          <li>
            A search is at most {QUERY_MAX.toLocaleString("en")} characters in
            Logs, 500 in Issues and 200 in Events.
          </li>
          <li>
            {TERMS_MAX} terms, each value of a list counting as one;{" "}
            {FIELDS_MAX} fields in Issues and Events.
          </li>
          <li>
            A value is at most {VALUE_MAX} characters, a regular expression{" "}
            {REGEX_MAX}.
          </li>
          <li>
            Regular expressions are RE2: no looking ahead or behind, no
            references back to a group, no atomic groups or possessive repeats.
          </li>
        </ul>
      </section>
    </Doc>
  );
}

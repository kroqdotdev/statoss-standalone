import { relations } from "drizzle-orm";
import {
  incident,
  incidentMonitor,
  incidentUpdate,
  monitor,
  monitorState,
  statusPage,
  subscriber,
  user,
} from "./schema";

export const userRelations = relations(user, ({ many }) => ({
  pages: many(statusPage),
}));

export const statusPageRelations = relations(statusPage, ({ one, many }) => ({
  owner: one(user, { fields: [statusPage.userId], references: [user.id] }),
  monitors: many(monitor),
  incidents: many(incident),
  subscribers: many(subscriber),
}));

export const monitorRelations = relations(monitor, ({ one, many }) => ({
  page: one(statusPage, {
    fields: [monitor.pageId],
    references: [statusPage.id],
  }),
  state: one(monitorState, {
    fields: [monitor.id],
    references: [monitorState.monitorId],
  }),
  incidents: many(incidentMonitor),
}));

export const incidentRelations = relations(incident, ({ one, many }) => ({
  page: one(statusPage, {
    fields: [incident.pageId],
    references: [statusPage.id],
  }),
  monitors: many(incidentMonitor),
  updates: many(incidentUpdate),
}));

export const incidentMonitorRelations = relations(
  incidentMonitor,
  ({ one }) => ({
    incident: one(incident, {
      fields: [incidentMonitor.incidentId],
      references: [incident.id],
    }),
    monitor: one(monitor, {
      fields: [incidentMonitor.monitorId],
      references: [monitor.id],
    }),
  }),
);

export const incidentUpdateRelations = relations(incidentUpdate, ({ one }) => ({
  incident: one(incident, {
    fields: [incidentUpdate.incidentId],
    references: [incident.id],
  }),
}));

export const subscriberRelations = relations(subscriber, ({ one }) => ({
  page: one(statusPage, {
    fields: [subscriber.pageId],
    references: [statusPage.id],
  }),
}));

-- Made by scripts/baseline.mts from src/db/schema.ts; do not edit it here.
CREATE TABLE `account` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_user_id_idx` ON `account` (`user_id`);--> statement-breakpoint
CREATE TABLE `alert` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`source_id` text,
	`monitor_id` text,
	`number` integer NOT NULL,
	`dedup_key` text NOT NULL,
	`scope` text NOT NULL,
	`status` text NOT NULL,
	`severity` text NOT NULL,
	`summary` text NOT NULL,
	`affected` text,
	`details` text,
	`via` text NOT NULL,
	`count` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`last_triggered_at` integer NOT NULL,
	`acknowledged_at` integer,
	`acknowledged_by` text,
	`resolved_at` integer,
	`resolved_by` text,
	`notified_at` integer,
	`repeats` integer DEFAULT 0 NOT NULL,
	`emailed_at` integer,
	`email_repeats` integer DEFAULT 0 NOT NULL,
	`held` integer DEFAULT false NOT NULL,
	`summarized_at` integer,
	`ack_until` integer,
	`snoozed` integer DEFAULT false NOT NULL,
	`grouped_into` text,
	`held_by_maintenance` text,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_id`) REFERENCES `alert_source`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `alert_held_idx` ON `alert` (`page_id`) WHERE held = 1 AND summarized_at IS NULL;--> statement-breakpoint
CREATE INDEX `alert_ack_until_idx` ON `alert` (`ack_until`) WHERE status = 'acknowledged' AND ack_until IS NOT NULL;--> statement-breakpoint
CREATE INDEX `alert_maintenance_idx` ON `alert` (`held_by_maintenance`) WHERE held_by_maintenance IS NOT NULL;--> statement-breakpoint
CREATE INDEX `alert_grouped_idx` ON `alert` (`grouped_into`) WHERE grouped_into IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `alert_open_idx` ON `alert` (`scope`,`dedup_key`) WHERE resolved_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `alert_page_number_idx` ON `alert` (`page_id`,`number`);--> statement-breakpoint
CREATE INDEX `alert_page_created_idx` ON `alert` (`page_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `alert_page_notified_idx` ON `alert` (`page_id`,`notified_at`);--> statement-breakpoint
CREATE INDEX `alert_triggered_idx` ON `alert` (`notified_at`) WHERE status = 'triggered';--> statement-breakpoint
CREATE TABLE `alert_destination` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`target` text NOT NULL,
	`secret` text,
	`eu` integer DEFAULT false NOT NULL,
	`emergency` integer DEFAULT false NOT NULL,
	`label` text,
	`external_id` text,
	`token` text,
	`confirmed_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `alert_destination_user_idx` ON `alert_destination` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `alert_destination_token_idx` ON `alert_destination` (`token`);--> statement-breakpoint
CREATE TABLE `alert_escalation` (
	`alert_id` text PRIMARY KEY NOT NULL,
	`policy_id` text NOT NULL,
	`level` integer NOT NULL,
	`loop` integer NOT NULL,
	`next_at` integer,
	FOREIGN KEY (`alert_id`) REFERENCES `alert`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `alert_escalation_next_idx` ON `alert_escalation` (`next_at`) WHERE next_at IS NOT NULL;--> statement-breakpoint
CREATE TABLE `alert_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`alert_id` text NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`by` text,
	`user_id` text,
	`body` text,
	FOREIGN KEY (`alert_id`) REFERENCES `alert`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `alert_log_alert_idx` ON `alert_log` (`alert_id`,`at`);--> statement-breakpoint
CREATE TABLE `alert_page` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`alert_id` text NOT NULL,
	`user_id` text NOT NULL,
	`method` text NOT NULL,
	`level` integer NOT NULL,
	`due_at` integer NOT NULL,
	`claimed_at` integer,
	`done_at` integer,
	`sent_at` integer,
	FOREIGN KEY (`alert_id`) REFERENCES `alert`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `alert_page_due_idx` ON `alert_page` (`due_at`) WHERE done_at IS NULL;--> statement-breakpoint
CREATE INDEX `alert_page_alert_idx` ON `alert_page` (`alert_id`);--> statement-breakpoint
CREATE TABLE `alert_request` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`action` text NOT NULL,
	`ok` integer NOT NULL,
	`status` text NOT NULL,
	`alert_id` text,
	`alias` text,
	`at` integer NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `alert_source`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `alert_request_at_idx` ON `alert_request` (`at`);--> statement-breakpoint
CREATE TABLE `alert_source` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'key' NOT NULL,
	`key_hash` text NOT NULL,
	`key` text NOT NULL,
	`own_routing` integer DEFAULT false NOT NULL,
	`repeat_minutes` integer DEFAULT 5 NOT NULL,
	`group_minutes` integer DEFAULT 0 NOT NULL,
	`paging` text DEFAULT 'page' NOT NULL,
	`escalation_policy_id` text,
	`imported_from` text,
	`last_event_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `alert_source_key_hash_idx` ON `alert_source` (`key_hash`);--> statement-breakpoint
CREATE INDEX `alert_source_page_idx` ON `alert_source` (`page_id`);--> statement-breakpoint
CREATE TABLE `alert_source_destination` (
	`source_id` text NOT NULL,
	`destination_id` text NOT NULL,
	PRIMARY KEY(`source_id`, `destination_id`),
	FOREIGN KEY (`source_id`) REFERENCES `alert_source`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`destination_id`) REFERENCES `alert_destination`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `alert_source_destination_destination_idx` ON `alert_source_destination` (`destination_id`);--> statement-breakpoint
CREATE TABLE `alert_source_member` (
	`source_id` text NOT NULL,
	`user_id` text NOT NULL,
	PRIMARY KEY(`source_id`, `user_id`),
	FOREIGN KEY (`source_id`) REFERENCES `alert_source`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `alert_source_member_user_idx` ON `alert_source_member` (`user_id`);--> statement-breakpoint
CREATE TABLE `api_key` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`key_hash` text NOT NULL,
	`prefix` text NOT NULL,
	`access` text NOT NULL,
	`page_id` text,
	`last_used_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`created_by` text,
	`oauth_grant_id` text,
	`oauth_app` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`oauth_grant_id`) REFERENCES `oauth_grant`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_key_hash_idx` ON `api_key` (`key_hash`);--> statement-breakpoint
CREATE INDEX `api_key_user_id_idx` ON `api_key` (`user_id`);--> statement-breakpoint
CREATE INDEX `api_key_oauth_grant_idx` ON `api_key` (`oauth_grant_id`);--> statement-breakpoint
CREATE TABLE `app` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`num` integer NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`platform` text,
	`page_id` text,
	`project_id` text,
	`created_at` integer NOT NULL,
	`first_event_at` integer,
	`last_event_at` integer,
	`issue_seq` integer DEFAULT 0 NOT NULL,
	`rules_seeded` integer DEFAULT false NOT NULL,
	`schema_version` integer DEFAULT 0 NOT NULL,
	`rules_version` integer DEFAULT 0 NOT NULL,
	`rules_read` integer DEFAULT 0 NOT NULL,
	`errors_share` integer DEFAULT 50 NOT NULL,
	`repository` text,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_num_idx` ON `app` (`num`);--> statement-breakpoint
CREATE UNIQUE INDEX `app_team_slug_idx` ON `app` (`team_id`,`slug`);--> statement-breakpoint
CREATE INDEX `app_page_idx` ON `app` (`page_id`);--> statement-breakpoint
CREATE INDEX `app_project_idx` ON `app` (`project_id`);--> statement-breakpoint
CREATE TABLE `app_environment` (
	`app_id` text NOT NULL,
	`name` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	PRIMARY KEY(`app_id`, `name`),
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `app_key` (
	`key` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`label` text NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	`allowed_origins` text DEFAULT '[]' NOT NULL,
	`rate_per_minute` integer DEFAULT 1200 NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `app_key_app_idx` ON `app_key` (`app_id`);--> statement-breakpoint
CREATE TABLE `app_num` (
	`num` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`app_id` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `app_release` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`version` text NOT NULL,
	`first_seen` integer,
	`last_seen` integer,
	`events` integer DEFAULT 0 NOT NULL,
	`released_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_release_app_version_idx` ON `app_release` (`app_id`,`version`);--> statement-breakpoint
CREATE INDEX `app_release_app_first_idx` ON `app_release` (`app_id`,`first_seen`);--> statement-breakpoint
CREATE TABLE `app_star` (
	`user_id` text NOT NULL,
	`app_id` text NOT NULL,
	PRIMARY KEY(`user_id`, `app_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `artifact_bundle` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`checksum` text NOT NULL,
	`release` text,
	`dist` text,
	`maps` integer NOT NULL,
	`debug_ids` text NOT NULL,
	`size` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_bundle_app_checksum_idx` ON `artifact_bundle` (`app_id`,`checksum`);--> statement-breakpoint
CREATE INDEX `artifact_bundle_app_created_idx` ON `artifact_bundle` (`app_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `audit_event` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`at` integer NOT NULL,
	`actor_id` text,
	`actor` text NOT NULL,
	`address` text,
	`action` text NOT NULL,
	`target_type` text,
	`target_id` text,
	`target_label` text,
	`detail` text,
	FOREIGN KEY (`team_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `audit_event_team_at_idx` ON `audit_event` (`team_id`,`at`);--> statement-breakpoint
CREATE TABLE `check_day` (
	`monitor_id` text NOT NULL,
	`ts` integer NOT NULL,
	`total` integer NOT NULL,
	`up` integer NOT NULL,
	`timeouts` integer NOT NULL,
	`slow` integer NOT NULL,
	`maintenance` integer NOT NULL,
	`latency_sum` integer NOT NULL,
	`latency_max` integer NOT NULL,
	`latency_n` integer NOT NULL,
	`hours` integer NOT NULL,
	PRIMARY KEY(`monitor_id`, `ts`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `check_hour` (
	`monitor_id` text NOT NULL,
	`ts` integer NOT NULL,
	`total` integer NOT NULL,
	`up` integer NOT NULL,
	`timeouts` integer NOT NULL,
	`slow` integer NOT NULL,
	`maintenance` integer NOT NULL,
	`latency_sum` integer NOT NULL,
	`latency_max` integer NOT NULL,
	`latency_n` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`monitor_id`, `ts`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `check_location_day` (
	`monitor_id` text NOT NULL,
	`ts` integer NOT NULL,
	`location` text NOT NULL,
	`up` integer NOT NULL,
	`latency_sum` integer NOT NULL,
	`down` integer DEFAULT 0 NOT NULL,
	`outage` integer,
	`latency_p50` integer,
	`latency_p95` integer,
	PRIMARY KEY(`monitor_id`, `ts`, `location`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `check_location_hour` (
	`monitor_id` text NOT NULL,
	`ts` integer NOT NULL,
	`location` text NOT NULL,
	`up` integer NOT NULL,
	`latency_sum` integer NOT NULL,
	`down` integer DEFAULT 0 NOT NULL,
	`outage` integer,
	`latency_p50` integer,
	`latency_p95` integer,
	PRIMARY KEY(`monitor_id`, `ts`, `location`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `check_region` (
	`monitor_num` integer NOT NULL,
	`ts` integer NOT NULL,
	`region` text NOT NULL,
	`location` text NOT NULL,
	`ok` integer NOT NULL,
	`status_code` integer,
	`latency_ms` integer,
	`error` text,
	`remote_ok` integer,
	`remote_latency_ms` integer,
	`remote_location` text,
	`latency_counted` integer,
	`outage` integer,
	PRIMARY KEY(`monitor_num`, `ts`, `region`),
	FOREIGN KEY (`monitor_num`) REFERENCES `monitor`(`num`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `check_result` (
	`monitor_num` integer NOT NULL,
	`ts` integer NOT NULL,
	`location` text NOT NULL,
	`ok` integer NOT NULL,
	`status_code` integer,
	`latency_ms` integer,
	`error` text,
	`maintenance` integer DEFAULT 0 NOT NULL,
	`remote_ok` integer,
	`remote_latency_ms` integer,
	`remote_location` text,
	`latency_counted` integer DEFAULT 1 NOT NULL,
	`first_error` text,
	`dns_ms` integer,
	`connect_ms` integer,
	`tls_ms` integer,
	`first_byte_ms` integer,
	`slow` integer,
	`address` text,
	`outage` integer,
	PRIMARY KEY(`monitor_num`, `ts`, `location`),
	FOREIGN KEY (`monitor_num`) REFERENCES `monitor`(`num`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `check_result_failed_idx` ON `check_result` (`monitor_num`,`ts`,`location`,`error`,`remote_ok`,`remote_location`) WHERE ok = 0 AND maintenance = 0;--> statement-breakpoint
CREATE TABLE `component_state` (
	`monitor_id` text NOT NULL,
	`status` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`monitor_id`, `at`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `contact_method` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`target` text NOT NULL,
	`secret` text,
	`emergency` integer DEFAULT true NOT NULL,
	`label` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `contact_method_user_idx` ON `contact_method` (`user_id`);--> statement-breakpoint
CREATE TABLE `cover_request` (
	`id` text PRIMARY KEY NOT NULL,
	`schedule_id` text NOT NULL,
	`requester_id` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`note` text,
	`created_at` integer NOT NULL,
	`taken_by` text,
	`taken_at` integer,
	`override_id` text,
	`cancelled_at` integer,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedule`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requester_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `cover_request_schedule_idx` ON `cover_request` (`schedule_id`,`ends_at`);--> statement-breakpoint
CREATE TABLE `dashboard` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`name` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `dashboard_team_idx` ON `dashboard` (`team_id`);--> statement-breakpoint
CREATE TABLE `dashboard_widget` (
	`id` text PRIMARY KEY NOT NULL,
	`dashboard_id` text NOT NULL,
	`position` integer NOT NULL,
	`kind` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`query` text,
	`body` text,
	`width` text DEFAULT 'half' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`dashboard_id`) REFERENCES `dashboard`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `dashboard_widget_dashboard_idx` ON `dashboard_widget` (`dashboard_id`,`position`);--> statement-breakpoint
CREATE TABLE `delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`kind` text NOT NULL,
	`channel` text NOT NULL,
	`target` text NOT NULL,
	`destination_id` text,
	`subscriber_id` text,
	`event` text NOT NULL,
	`subject` text NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 1 NOT NULL,
	`next_at` integer,
	`answer` text,
	`payload` text,
	`message_id` text,
	`report` text,
	`report_detail` text,
	`report_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `delivery_page_idx` ON `delivery` (`page_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `delivery_due_idx` ON `delivery` (`status`,`next_at`);--> statement-breakpoint
CREATE INDEX `delivery_message_idx` ON `delivery` (`message_id`) WHERE message_id IS NOT NULL;--> statement-breakpoint
CREATE TABLE `deploy` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`version` text NOT NULL,
	`url` text,
	`note` text,
	`monitor_ids` text,
	`ts` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `deploy_page_id_ts_idx` ON `deploy` (`page_id`,`ts`);--> statement-breakpoint
CREATE TABLE `draft_use` (
	`user_id` text NOT NULL,
	`day` text NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`user_id`, `day`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `errors_sync` (
	`id` integer PRIMARY KEY NOT NULL,
	`received_up_to` integer NOT NULL,
	`keys_pushed_at` integer
);
--> statement-breakpoint
CREATE TABLE `escalation_level` (
	`id` text PRIMARY KEY NOT NULL,
	`policy_id` text NOT NULL,
	`position` integer NOT NULL,
	`delay_minutes` integer NOT NULL,
	`targets` text NOT NULL,
	FOREIGN KEY (`policy_id`) REFERENCES `escalation_policy`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `escalation_level_policy_idx` ON `escalation_level` (`policy_id`,`position`);--> statement-breakpoint
CREATE TABLE `escalation_policy` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`name` text NOT NULL,
	`repeat` integer DEFAULT 0 NOT NULL,
	`imported_from` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `escalation_policy_team_idx` ON `escalation_policy` (`team_id`);--> statement-breakpoint
CREATE TABLE `incident` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`impact` text DEFAULT 'partial' NOT NULL,
	`started_at` integer NOT NULL,
	`ends_at` integer,
	`resolved_at` integer,
	`quiet` integer DEFAULT false NOT NULL,
	`auto` integer DEFAULT false NOT NULL,
	`reopened_at` integer,
	`watch_since` integer,
	`postmortem` text,
	`notified_at` integer,
	`reminded_at` integer,
	`remind_hour` integer DEFAULT true NOT NULL,
	`remind_day` integer DEFAULT false NOT NULL,
	`reminded_day_at` integer,
	`series_id` text,
	`series_at` integer,
	`nudged_at` integer,
	`nudges` integer DEFAULT 0 NOT NULL,
	`internal` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`series_id`) REFERENCES `maintenance_series`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `incident_page_id_started_at_idx` ON `incident` (`page_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `incident_alert` (
	`incident_id` text NOT NULL,
	`alert_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`incident_id`, `alert_id`),
	FOREIGN KEY (`incident_id`) REFERENCES `incident`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`alert_id`) REFERENCES `alert`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `incident_alert_alert_idx` ON `incident_alert` (`alert_id`);--> statement-breakpoint
CREATE TABLE `incident_issue` (
	`incident_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`incident_id`, `issue_id`),
	FOREIGN KEY (`incident_id`) REFERENCES `incident`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `incident_issue_issue_idx` ON `incident_issue` (`issue_id`);--> statement-breakpoint
CREATE TABLE `incident_monitor` (
	`incident_id` text NOT NULL,
	`monitor_id` text NOT NULL,
	`impact` text,
	PRIMARY KEY(`incident_id`, `monitor_id`),
	FOREIGN KEY (`incident_id`) REFERENCES `incident`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `incident_monitor_monitor_id_idx` ON `incident_monitor` (`monitor_id`);--> statement-breakpoint
CREATE TABLE `incident_template` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`status` text,
	`impact` text DEFAULT 'partial' NOT NULL,
	`body` text NOT NULL,
	`monitor_ids` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `incident_template_page_id_idx` ON `incident_template` (`page_id`);--> statement-breakpoint
CREATE TABLE `incident_update` (
	`id` text PRIMARY KEY NOT NULL,
	`incident_id` text NOT NULL,
	`status` text NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL,
	`author_id` text,
	FOREIGN KEY (`incident_id`) REFERENCES `incident`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`author_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `incident_update_incident_id_idx` ON `incident_update` (`incident_id`);--> statement-breakpoint
CREATE TABLE `invitation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`inviter_id` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`inviter_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `invitation_organization_id_idx` ON `invitation` (`organization_id`);--> statement-breakpoint
CREATE INDEX `invitation_email_idx` ON `invitation` (`email`);--> statement-breakpoint
CREATE TABLE `issue` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`num` integer NOT NULL,
	`title` text NOT NULL,
	`culprit` text DEFAULT '' NOT NULL,
	`level` text DEFAULT 'error' NOT NULL,
	`type` text DEFAULT 'error' NOT NULL,
	`platform` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'unresolved' NOT NULL,
	`substatus` text DEFAULT 'new' NOT NULL,
	`substatus_at` integer DEFAULT 0 NOT NULL,
	`priority` text DEFAULT 'high' NOT NULL,
	`priority_set` integer DEFAULT false NOT NULL,
	`assignee_id` text,
	`first_seen` integer NOT NULL,
	`last_seen` integer NOT NULL,
	`times_seen` integer DEFAULT 0 NOT NULL,
	`resolved_at` integer,
	`archived_until` integer,
	`reviewed_at` integer,
	`created_at` integer NOT NULL,
	`first_release` text DEFAULT '' NOT NULL,
	`last_release` text DEFAULT '' NOT NULL,
	`resolve_after` text,
	`resolve_after_at` integer,
	`resolved_in_release` text,
	`category` text DEFAULT '' NOT NULL,
	`hash_count` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`assignee_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `issue_app_num_idx` ON `issue` (`app_id`,`num`);--> statement-breakpoint
CREATE INDEX `issue_app_status_idx` ON `issue` (`app_id`,`status`,`last_seen`);--> statement-breakpoint
CREATE INDEX `issue_substatus_idx` ON `issue` (`substatus`,`substatus_at`);--> statement-breakpoint
CREATE INDEX `issue_merged_idx` ON `issue` (`app_id`) WHERE "issue"."hash_count" > 1;--> statement-breakpoint
CREATE TABLE `issue_activity` (
	`id` text PRIMARY KEY NOT NULL,
	`issue_id` text NOT NULL,
	`user_id` text,
	`kind` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `issue_activity_issue_idx` ON `issue_activity` (`issue_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `issue_alert_fire` (
	`rule_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`release` text DEFAULT '' NOT NULL,
	`fired_at` integer NOT NULL,
	PRIMARY KEY(`rule_id`, `issue_id`, `release`),
	FOREIGN KEY (`rule_id`) REFERENCES `issue_alert_rule`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `issue_alert_fire_issue_idx` ON `issue_alert_fire` (`issue_id`);--> statement-breakpoint
CREATE TABLE `issue_alert_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`source_id` text NOT NULL,
	`on_new` integer DEFAULT true NOT NULL,
	`on_regressed` integer DEFAULT true NOT NULL,
	`on_escalating` integer DEFAULT false NOT NULL,
	`event_count` integer DEFAULT 0 NOT NULL,
	`event_minutes` integer DEFAULT 60 NOT NULL,
	`min_priority` text DEFAULT 'high' NOT NULL,
	`min_level` text,
	`environments` text,
	`release` text,
	`tags` text,
	`categories` text,
	`throttle` text DEFAULT 'release' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`last_fired_at` integer,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_id`) REFERENCES `alert_source`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `issue_alert_rule_app_idx` ON `issue_alert_rule` (`app_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `issue_alert_rule_source_idx` ON `issue_alert_rule` (`source_id`);--> statement-breakpoint
CREATE TABLE `issue_hash` (
	`app_id` text NOT NULL,
	`group_hash` text NOT NULL,
	`issue_id` text NOT NULL,
	PRIMARY KEY(`app_id`, `group_hash`),
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `issue_hash_issue_idx` ON `issue_hash` (`issue_id`);--> statement-breakpoint
CREATE TABLE `issue_seen` (
	`user_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`seen_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `issue_id`),
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `log_alert_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`source_id` text NOT NULL,
	`query` text DEFAULT '' NOT NULL,
	`kind` text NOT NULL,
	`threshold` integer DEFAULT 1 NOT NULL,
	`window_minutes` integer DEFAULT 5 NOT NULL,
	`confirm_minutes` integer DEFAULT 0 NOT NULL,
	`recover_minutes` integer DEFAULT 5 NOT NULL,
	`environments` text,
	`enabled` integer DEFAULT true NOT NULL,
	`holding_since` integer,
	`clear_since` integer,
	`firing` integer DEFAULT false NOT NULL,
	`last_checked_at` integer,
	`last_count` integer,
	`last_fired_at` integer,
	`last_error` text,
	`retry_at` integer,
	`last_window_end` integer,
	`armed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_id`) REFERENCES `alert_source`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `log_alert_rule_app_idx` ON `log_alert_rule` (`app_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `log_alert_rule_source_idx` ON `log_alert_rule` (`source_id`);--> statement-breakpoint
CREATE TABLE `logs_setting` (
	`team_id` text PRIMARY KEY NOT NULL,
	`daily_cap_bytes` integer NOT NULL,
	`retention_days` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `maintenance_series` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`cadence` text NOT NULL,
	`zone` text NOT NULL,
	`first_starts_at` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`monitor_ids` text,
	`quiet` integer DEFAULT false NOT NULL,
	`remind_hour` integer DEFAULT true NOT NULL,
	`remind_day` integer DEFAULT false NOT NULL,
	`made_through` integer NOT NULL,
	`stopped_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `maintenance_series_page_id_idx` ON `maintenance_series` (`page_id`);--> statement-breakpoint
CREATE TABLE `member` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `member_organization_user_idx` ON `member` (`organization_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `member_user_id_idx` ON `member` (`user_id`);--> statement-breakpoint
CREATE TABLE `monitor` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`name` text NOT NULL,
	`type` text DEFAULT 'http' NOT NULL,
	`url` text NOT NULL,
	`port` integer,
	`dns_type` text,
	`dns_expect` text,
	`warn_days` integer,
	`heartbeat_token` text,
	`heartbeat_period_seconds` integer,
	`heartbeat_grace_seconds` integer,
	`heartbeat_last_at` integer,
	`expect_status` integer,
	`group_name` text,
	`method` text DEFAULT 'GET' NOT NULL,
	`headers` text,
	`body` text,
	`keyword` text,
	`keyword_mode` text DEFAULT 'present' NOT NULL,
	`slow_threshold_ms` integer,
	`slow_thresholds` text,
	`latency_locations` text,
	`home_places` text,
	`vendor_url` text,
	`vendor_component` text,
	`expires_at` integer,
	`vendor_state_at` integer,
	`interval_seconds` integer,
	`pinned_region` text,
	`position` integer DEFAULT 0 NOT NULL,
	`archived_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`num` integer,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `monitor_page_id_idx` ON `monitor` (`page_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_heartbeat_token_idx` ON `monitor` (`heartbeat_token`);--> statement-breakpoint
CREATE UNIQUE INDEX `monitor_num_idx` ON `monitor` (`num`);--> statement-breakpoint
CREATE TABLE `monitor_home` (
	`monitor_id` text NOT NULL,
	`region` text NOT NULL,
	`place` text NOT NULL,
	`since` integer NOT NULL,
	PRIMARY KEY(`monitor_id`, `region`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `monitor_region_state` (
	`monitor_id` text NOT NULL,
	`region` text NOT NULL,
	`status` text NOT NULL,
	`consecutive_fails` integer NOT NULL,
	`since` integer NOT NULL,
	`checked_at` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`monitor_id`, `region`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `monitor_state` (
	`monitor_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`consecutive_fails` integer NOT NULL,
	`consecutive_slow` integer DEFAULT 0 NOT NULL,
	`since` integer NOT NULL,
	`last_alert_at` integer,
	`scope` text,
	FOREIGN KEY (`monitor_id`) REFERENCES `monitor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `notification_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`method` text NOT NULL,
	`delay_minutes` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `notification_rule_user_idx` ON `notification_rule` (`user_id`);--> statement-breakpoint
CREATE TABLE `oauth_client` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text,
	`uri` text,
	`redirect_uris` text NOT NULL,
	`application_type` text NOT NULL,
	`created_at` integer NOT NULL,
	`fetched_at` integer,
	`expires_at` integer
);
--> statement-breakpoint
CREATE TABLE `oauth_code` (
	`code_hash` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`user_id` text NOT NULL,
	`team_id` text NOT NULL,
	`scope` text NOT NULL,
	`app_id` text,
	`resource` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`code_challenge` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`grant_id` text,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oauth_code_expires_idx` ON `oauth_code` (`expires_at`);--> statement-breakpoint
CREATE TABLE `oauth_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`user_id` text NOT NULL,
	`team_id` text NOT NULL,
	`scope` text NOT NULL,
	`app_id` text,
	`resource` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oauth_grant_user_idx` ON `oauth_grant` (`user_id`);--> statement-breakpoint
CREATE INDEX `oauth_grant_team_idx` ON `oauth_grant` (`team_id`);--> statement-breakpoint
CREATE TABLE `oauth_token` (
	`id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`kind` text NOT NULL,
	`token_hash` text NOT NULL,
	`scope` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`grant_id`) REFERENCES `oauth_grant`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_token_hash_idx` ON `oauth_token` (`token_hash`);--> statement-breakpoint
CREATE INDEX `oauth_token_grant_idx` ON `oauth_token` (`grant_id`);--> statement-breakpoint
CREATE INDEX `oauth_token_expires_idx` ON `oauth_token` (`expires_at`);--> statement-breakpoint
CREATE TABLE `oncall_calendar` (
	`user_id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oncall_calendar_token_unique` ON `oncall_calendar` (`token`);--> statement-breakpoint
CREATE TABLE `organization` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`logo` text,
	`created_at` integer NOT NULL,
	`metadata` text,
	`require_two_factor` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `organization_slug_unique` ON `organization` (`slug`);--> statement-breakpoint
CREATE TABLE `page_alert_destination` (
	`page_id` text NOT NULL,
	`destination_id` text NOT NULL,
	PRIMARY KEY(`page_id`, `destination_id`),
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`destination_id`) REFERENCES `alert_destination`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_alert_destination_destination_idx` ON `page_alert_destination` (`destination_id`);--> statement-breakpoint
CREATE TABLE `page_alert_member` (
	`page_id` text NOT NULL,
	`user_id` text NOT NULL,
	PRIMARY KEY(`page_id`, `user_id`),
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_alert_member_user_idx` ON `page_alert_member` (`user_id`);--> statement-breakpoint
CREATE TABLE `page_asset` (
	`page_id` text NOT NULL,
	`kind` text NOT NULL,
	`content_type` text NOT NULL,
	`data` blob NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`page_id`, `kind`),
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `page_viewer` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`email` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_signed_in_at` integer,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `page_viewer_page_email_idx` ON `page_viewer` (`page_id`,`email`);--> statement-breakpoint
CREATE TABLE `page_viewer_token` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`email` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_viewer_token_expires_idx` ON `page_viewer_token` (`expires_at`);--> statement-breakpoint
CREATE TABLE `person_setting` (
	`user_id` text PRIMARY KEY NOT NULL,
	`time_zone` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `prober` (
	`name` text PRIMARY KEY NOT NULL,
	`label` text,
	`region` text NOT NULL,
	`source` text DEFAULT 'self' NOT NULL,
	`fly_machine_id` text,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer
);
--> statement-breakpoint
CREATE TABLE `project` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`hue` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_team_slug_idx` ON `project` (`team_id`,`slug`);--> statement-breakpoint
CREATE TABLE `provisioned` (
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`item_id` text NOT NULL,
	`detail` text DEFAULT '{}' NOT NULL,
	`gone_at` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`kind`, `key`)
);
--> statement-breakpoint
CREATE INDEX `provisioned_item_idx` ON `provisioned` (`item_id`);--> statement-breakpoint
CREATE TABLE `saved_view` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`area` text NOT NULL,
	`name` text NOT NULL,
	`query` text DEFAULT '' NOT NULL,
	`filters` text DEFAULT '{}' NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `saved_view_team_idx` ON `saved_view` (`team_id`,`area`);--> statement-breakpoint
CREATE TABLE `schedule` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`name` text NOT NULL,
	`time_zone` text NOT NULL,
	`imported_from` text,
	`created_at` integer NOT NULL,
	`slack_destination_id` text,
	`on_call_now` text,
	`slack_workspace_id` text,
	`slack_group_id` text,
	`slack_group_handle` text,
	`slack_group_members` text,
	`slack_group_error` text,
	`slack_group_synced_at` integer,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `schedule_team_idx` ON `schedule` (`team_id`);--> statement-breakpoint
CREATE TABLE `schedule_layer` (
	`id` text PRIMARY KEY NOT NULL,
	`schedule_id` text NOT NULL,
	`position` integer NOT NULL,
	`name` text NOT NULL,
	`unit` text NOT NULL,
	`length` integer NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer,
	`members` text NOT NULL,
	`restriction` text,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedule`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `schedule_layer_schedule_idx` ON `schedule_layer` (`schedule_id`);--> statement-breakpoint
CREATE TABLE `schedule_override` (
	`id` text PRIMARY KEY NOT NULL,
	`schedule_id` text NOT NULL,
	`user_id` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`schedule_id`) REFERENCES `schedule`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `schedule_override_schedule_idx` ON `schedule_override` (`schedule_id`,`ends_at`);--> statement-breakpoint
CREATE TABLE `schema_change` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`at` integer NOT NULL,
	`actor_id` text,
	`actor` text NOT NULL,
	`via` text NOT NULL,
	`summary` text NOT NULL,
	`changes` text NOT NULL,
	`touched` text NOT NULL,
	`undo_of` text,
	`undone_at` integer,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `schema_change_app_at_idx` ON `schema_change` (`app_id`,`at`);--> statement-breakpoint
CREATE TABLE `schema_item` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`kept` integer DEFAULT false NOT NULL,
	`label` text,
	`color` text,
	`severity` integer,
	`position` integer DEFAULT 0 NOT NULL,
	`hidden` integer DEFAULT false NOT NULL,
	`merged_into` text,
	`owner_id` text,
	`field_type` text,
	`unit` text,
	`filterable` integer DEFAULT false NOT NULL,
	`first_seen` integer,
	`last_seen` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `schema_item_app_kind_key_idx` ON `schema_item` (`app_id`,`kind`,`key`);--> statement-breakpoint
CREATE TABLE `schema_plan` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`version` integer NOT NULL,
	`changes` text NOT NULL,
	`key_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `schema_plan_expires_idx` ON `schema_plan` (`expires_at`);--> statement-breakpoint
CREATE TABLE `schema_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` text NOT NULL,
	`position` integer NOT NULL,
	`subject` text NOT NULL,
	`tag_key` text,
	`match` text NOT NULL,
	`value` text NOT NULL,
	`level` text,
	`category` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`app_id`) REFERENCES `app`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `schema_rule_app_idx` ON `schema_rule` (`app_id`,`position`);--> statement-breakpoint
CREATE TABLE `secrets_check` (
	`id` integer PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `server_setting` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL,
	`updated_by` text,
	FOREIGN KEY (`updated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	`active_organization_id` text,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_token_unique` ON `session` (`token`);--> statement-breakpoint
CREATE INDEX `session_user_id_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE TABLE `slack_member` (
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`slack_user_id` text,
	`checked_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `user_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `slack_workspace`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `slack_workspace` (
	`id` text PRIMARY KEY NOT NULL,
	`team_id` text NOT NULL,
	`slack_team_id` text NOT NULL,
	`name` text NOT NULL,
	`bot_token` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `slack_workspace_team_idx` ON `slack_workspace` (`team_id`,`slack_team_id`);--> statement-breakpoint
CREATE TABLE `sso_provider` (
	`id` text PRIMARY KEY NOT NULL,
	`issuer` text NOT NULL,
	`oidc_config` text,
	`saml_config` text,
	`user_id` text,
	`provider_id` text NOT NULL,
	`organization_id` text,
	`domain` text NOT NULL,
	`domain_verified` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`kind` text DEFAULT 'saml' NOT NULL,
	`require_sso` integer DEFAULT false NOT NULL,
	`activated_at` integer,
	`activated_by` text,
	`cert_expires_at` integer,
	`cert_warned_days` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_provider_provider_id_unique` ON `sso_provider` (`provider_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `sso_provider_organization_idx` ON `sso_provider` (`organization_id`);--> statement-breakpoint
CREATE TABLE `sso_setup_link` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` text NOT NULL,
	`sent_to` text,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sso_setup_link_token_hash_unique` ON `sso_setup_link` (`token_hash`);--> statement-breakpoint
CREATE TABLE `status_page` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`custom_domain` text,
	`alerts_enabled` integer DEFAULT true NOT NULL,
	`alert_owner_email` integer DEFAULT true NOT NULL,
	`repeat_alert_minutes` integer DEFAULT 0 NOT NULL,
	`region_hold_minutes` integer DEFAULT 5 NOT NULL,
	`escalation_policy_id` text,
	`ack_timeout_minutes` integer DEFAULT 240 NOT NULL,
	`subscriber_outage_minutes` integer DEFAULT 5 NOT NULL,
	`uptime_target` real,
	`description` text,
	`support_url` text,
	`accent` text,
	`theme` text DEFAULT 'auto' NOT NULL,
	`timezone` text DEFAULT 'UTC' NOT NULL,
	`noindex` integer DEFAULT false NOT NULL,
	`password_hash` text,
	`embed_key` text,
	`is_private` integer DEFAULT false NOT NULL,
	`viewer_domains` text DEFAULT '[]' NOT NULL,
	`viewer_secret` text,
	`viewer_networks` text DEFAULT '[]' NOT NULL,
	`show_deploys` integer DEFAULT false NOT NULL,
	`show_locations` integer DEFAULT true NOT NULL,
	`latency_locations` text,
	`uptime_regions` text,
	`home_places` text,
	`vendors_count` integer DEFAULT false NOT NULL,
	`default_range` text DEFAULT '24h' NOT NULL,
	`powered_by` integer DEFAULT true NOT NULL,
	`custom_css` text,
	`footer_links` text DEFAULT '[]' NOT NULL,
	`fold_groups` integer DEFAULT false NOT NULL,
	`overview` integer DEFAULT true NOT NULL,
	`overview_hidden` text,
	`monthly_report` integer DEFAULT true NOT NULL,
	`last_report_month` text,
	`setup_done_at` integer,
	`alert_step_done_at` integer,
	`internal` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `status_page_slug_idx` ON `status_page` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `status_page_custom_domain_idx` ON `status_page` (`custom_domain`);--> statement-breakpoint
CREATE INDEX `status_page_user_id_idx` ON `status_page` (`user_id`);--> statement-breakpoint
CREATE INDEX `status_page_project_idx` ON `status_page` (`project_id`);--> statement-breakpoint
CREATE TABLE `subscriber` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`kind` text DEFAULT 'email' NOT NULL,
	`email` text NOT NULL,
	`label` text,
	`external_id` text,
	`token` text NOT NULL,
	`monitor_ids` text,
	`secret` text,
	`confirmed_at` integer,
	`failures` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `status_page`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `subscriber_page_id_email_idx` ON `subscriber` (`page_id`,`email`);--> statement-breakpoint
CREATE UNIQUE INDEX `subscriber_token_idx` ON `subscriber` (`token`);--> statement-breakpoint
CREATE TABLE `two_factor` (
	`id` text PRIMARY KEY NOT NULL,
	`secret` text NOT NULL,
	`backup_codes` text NOT NULL,
	`user_id` text NOT NULL,
	`verified` integer DEFAULT true NOT NULL,
	`failed_verification_count` integer DEFAULT 0 NOT NULL,
	`locked_until` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `two_factor_user_id_idx` ON `two_factor` (`user_id`);--> statement-breakpoint
CREATE INDEX `two_factor_secret_idx` ON `two_factor` (`secret`);--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`two_factor_enabled` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_email_unique` ON `user` (`email`);--> statement-breakpoint
CREATE TABLE `vendor_status` (
	`url` text PRIMARY KEY NOT NULL,
	`name` text,
	`components` text,
	`incidents` text,
	`fetched_at` integer,
	`tried_at` integer,
	`error` text
);
--> statement-breakpoint
CREATE TABLE `verification` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);
--> statement-breakpoint
-- Gives every new monitor the next number, which its checks are keyed by.
CREATE TRIGGER `monitor_num_assign` AFTER INSERT ON `monitor` WHEN NEW.`num` IS NULL
BEGIN
	UPDATE `monitor` SET `num` = MAX(
		COALESCE((SELECT MAX(`num`) FROM `monitor`), 0),
		COALESCE((SELECT MAX(`monitor_num`) FROM `check_result`), 0)
	) + 1 WHERE `id` = NEW.`id`;
END;

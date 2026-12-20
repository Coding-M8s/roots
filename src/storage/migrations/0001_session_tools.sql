CREATE TABLE `schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`project_path` text NOT NULL,
	`prompt` text NOT NULL,
	`instance_id` text,
	`model_id` text,
	`access` text DEFAULT 'ask' NOT NULL,
	`rule` text NOT NULL,
	`use_worktree` integer DEFAULT 0 NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`next_run_at` integer,
	`last_run_at` integer,
	`last_session_id` text,
	`last_result` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `home_path` text;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `branch` text;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `base_ref` text;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `access` text DEFAULT 'ask' NOT NULL;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `kind` text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `parent_id` text;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `pinned_at` integer;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `sleep_until` integer;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `archived_at` integer;--> statement-breakpoint
ALTER TABLE `roots_sessions` ADD `pr_url` text;
CREATE TABLE `agent_instances` (
	`id` text PRIMARY KEY NOT NULL,
	`driver_id` text NOT NULL,
	`display_name` text NOT NULL,
	`config_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `context_handoffs` (
	`id` text PRIMARY KEY NOT NULL,
	`roots_session_id` text NOT NULL,
	`from_instance_id` text,
	`to_instance_id` text NOT NULL,
	`native_session_id` text,
	`upto_seq` integer NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL,
	`status` text NOT NULL,
	`error` text,
	FOREIGN KEY (`roots_session_id`) REFERENCES `roots_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `conversation_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`roots_session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`instance_id` text,
	`model_id` text,
	`turn_id` text,
	`content` text DEFAULT '' NOT NULL,
	`meta_json` text,
	`status` text DEFAULT 'complete' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`roots_session_id`) REFERENCES `roots_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_seq_uq` ON `conversation_messages` (`roots_session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `execution_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`roots_session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`turn_id` text,
	`instance_id` text,
	`type` text NOT NULL,
	`payload_json` text NOT NULL,
	`ts` integer NOT NULL,
	FOREIGN KEY (`roots_session_id`) REFERENCES `roots_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `events_session_seq` ON `execution_events` (`roots_session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `native_agent_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`roots_session_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`native_session_id` text NOT NULL,
	`model_id` text,
	`created_at` integer NOT NULL,
	`last_used_at` integer NOT NULL,
	`handoff_seq` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`roots_session_id`) REFERENCES `roots_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `native_sessions_uq` ON `native_agent_sessions` (`roots_session_id`,`instance_id`);--> statement-breakpoint
CREATE TABLE `roots_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_path` text NOT NULL,
	`title` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`active_instance_id` text,
	`active_model_id` text,
	`status` text DEFAULT 'active' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user_preferences` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL
);

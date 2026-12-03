CREATE TABLE `outing_coorganizer` (
	`id` text PRIMARY KEY NOT NULL,
	`outing_id` text NOT NULL,
	`remote_actor_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`outing_id`) REFERENCES `outing`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`remote_actor_id`) REFERENCES `remote_actor`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outing_coorganizer_uq` ON `outing_coorganizer` (`outing_id`,`remote_actor_id`);--> statement-breakpoint
CREATE INDEX `outing_coorganizer_actor_idx` ON `outing_coorganizer` (`remote_actor_id`);
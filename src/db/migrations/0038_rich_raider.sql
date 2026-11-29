CREATE TABLE `outing_claim` (
	`id` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`outing_id` text NOT NULL,
	`invitation_id` text,
	`kind` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`used_by_actor_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`outing_id`) REFERENCES `outing`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`invitation_id`) REFERENCES `invitation`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`used_by_actor_id`) REFERENCES `remote_actor`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outing_claim_code_hash_unique` ON `outing_claim` (`code_hash`);--> statement-breakpoint
CREATE INDEX `outing_claim_outing_idx` ON `outing_claim` (`outing_id`);--> statement-breakpoint
CREATE INDEX `outing_claim_expires_idx` ON `outing_claim` (`expires_at`);
-- Hand-written head and tail: the vector extension, and PLAIN storage so a 384-float vector stays inline (no TOAST).
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TABLE "parl_record_vectors" (
	"kind" text NOT NULL,
	"id" text NOT NULL,
	"model" text NOT NULL,
	"embedding" vector(384) NOT NULL,
	CONSTRAINT "parl_record_vectors_kind_id_pk" PRIMARY KEY("kind","id")
);
--> statement-breakpoint
CREATE TABLE "parl_speech_chunks" (
	"speech_key" text NOT NULL,
	"chunk" integer NOT NULL,
	"text" text NOT NULL,
	"model" text NOT NULL,
	"embedding" vector(384) NOT NULL,
	CONSTRAINT "parl_speech_chunks_speech_key_chunk_pk" PRIMARY KEY("speech_key","chunk")
);
--> statement-breakpoint
CREATE TABLE "transcript_chunks" (
	"session_id" uuid NOT NULL,
	"chunk" integer NOT NULL,
	"start_ms" integer NOT NULL,
	"end_ms" integer NOT NULL,
	"speakers" text[] NOT NULL,
	"text" text NOT NULL,
	"model" text NOT NULL,
	"embedding" vector(384) NOT NULL,
	CONSTRAINT "transcript_chunks_session_id_chunk_pk" PRIMARY KEY("session_id","chunk")
);
--> statement-breakpoint
ALTER TABLE "parl_record_vectors" ADD CONSTRAINT "parl_record_vectors_kind_id_parl_record_embeddings_kind_id_fk" FOREIGN KEY ("kind","id") REFERENCES "public"."parl_record_embeddings"("kind","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parl_speech_chunks" ADD CONSTRAINT "parl_speech_chunks_speech_key_parl_speech_embeddings_speech_key_fk" FOREIGN KEY ("speech_key") REFERENCES "public"."parl_speech_embeddings"("speech_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_chunks" ADD CONSTRAINT "transcript_chunks_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parl_record_vectors" ALTER COLUMN "embedding" SET STORAGE PLAIN;--> statement-breakpoint
ALTER TABLE "parl_speech_chunks" ALTER COLUMN "embedding" SET STORAGE PLAIN;--> statement-breakpoint
ALTER TABLE "transcript_chunks" ALTER COLUMN "embedding" SET STORAGE PLAIN;

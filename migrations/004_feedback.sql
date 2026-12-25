-- Responses are private page metadata. They never enter the manuscript, full
-- text index, version history or public discussion feed.
CREATE TABLE page_forms (
    page_id uuid PRIMARY KEY REFERENCES pages ON DELETE CASCADE,
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    fields text[] NOT NULL CHECK (cardinality(fields) BETWEEN 1 AND 12)
);
CREATE TABLE form_responses (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
    request_id uuid NOT NULL,
    fields text[] NOT NULL,
    answers text[] NOT NULL CHECK (cardinality(fields) = cardinality(answers)),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (page_id, request_id)
);
CREATE INDEX responses_by_page ON form_responses(page_id, id);
CREATE TABLE page_comments (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    page_id uuid NOT NULL REFERENCES pages ON DELETE CASCADE,
    grant_hash text NOT NULL,
    request_id uuid NOT NULL,
    guest boolean NOT NULL,
    quote text NOT NULL,
    body text NOT NULL,
    resolved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (page_id, request_id)
);
CREATE INDEX comments_by_page ON page_comments(page_id, id);

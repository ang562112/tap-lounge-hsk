-- Agent chat daily caps (src/chat.js SCHEMA). day = UTC date, k = 'all' or 'v:<hash>'.
CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, k));

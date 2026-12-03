-- ISOLATED AUTH FIXTURE: nothing but an EMPTY `wtf` schema, so the Data API's
-- exposed-schemas setting (config.toml) can name it before the preview package
-- runs. No other game lives in this project.
create schema wtf;
revoke all on schema wtf from public;
comment on schema wtf is 'EMPTY placeholder until the WTF preview package.';

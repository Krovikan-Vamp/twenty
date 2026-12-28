// Secrets set with `wrangler secret put`; not visible to `wrangler types`.
interface Env {
	R2_ACCESS_KEY_ID: string;
	R2_SECRET_ACCESS_KEY: string;
	APP_SECRET: string;
	ENCRYPTION_KEY: string;
	OPS_TOKEN?: string;
	// Local development only; see src/dev-container.ts.
	DEV_UPSTREAM?: string;
	EMAIL_SMTP_PASSWORD?: string;
	EMAIL_FROM_ADDRESS?: string;
}

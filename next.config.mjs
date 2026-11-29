/** @type {import('next').NextConfig} */
const config = {
  output: process.env.NEXT_STANDALONE === "1" ? "standalone" : undefined,
  serverExternalPackages: ["postgres", "node-cron"],
};

export default config;

import domainsConfig from "../localdomain";

const domains: typeof domainsConfig & { host?: string; apiHost?: string } = domainsConfig;

export const localdomain: string = domains.main;
export const localapidomain: string = domains.api;
export const localport: number = domains.port || 8080;
export const localapiport: number = domains.apiPort || 3000;
export const localhost: string = domains.host || `https://${localdomain}.liftosaur.com:${localport}`;
export const localapihost: string = domains.apiHost || `https://${localapidomain}.liftosaur.com:${localapiport}`;
export const localmetroport: number = domains.metroPort || 8081;

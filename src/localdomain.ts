import domains from "../localdomain";

export const localdomain: string = domains.main;
export const localapidomain: string = domains.api;
export const localport: number = domains.port || 8080;
export const localapiport: number = domains.apiPort || 3000;
export const localapihost: string =
  (domains as { apiHost?: string }).apiHost || `https://${localapidomain}.liftosaur.com:${localapiport}`;
export const localmetroport: number = domains.metroPort || 8081;

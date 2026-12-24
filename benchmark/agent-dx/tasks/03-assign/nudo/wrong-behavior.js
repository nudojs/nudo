export let config = { host: "localhost", port: 8080 };
// Wrong behavior: stores port as a string, violating the inferred number shape obligation.
config = { host: "api", port: "8080" };

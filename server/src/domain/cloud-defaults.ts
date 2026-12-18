/**
 * Env every service container gets without being asked, so no AWS SDK call can reach real AWS.
 * A service's own env in verilizer.yaml is applied on top and wins.
 *
 * Spring Cloud AWS 3.x ignores AWS_ENDPOINT_URL (its SDK predates it), so it gets the same URL as
 * SPRING_CLOUD_AWS_ENDPOINT. Its region and credentials already come from AWS_REGION and AWS_ACCESS_KEY_ID /
 * AWS_SECRET_ACCESS_KEY through the SDK's default chains. Path-style S3 because `<bucket>.<endpoint host>`
 * does not resolve inside the env's network.
 */
export function cloudDefaults(endpoint: string, region: string): Record<string, string> {
  return {
    AWS_ENDPOINT_URL: endpoint, AWS_REGION: region, AWS_DEFAULT_REGION: region,
    AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
    SPRING_CLOUD_AWS_ENDPOINT: endpoint, SPRING_CLOUD_AWS_S3_PATH_STYLE_ACCESS_ENABLED: 'true',
  };
}

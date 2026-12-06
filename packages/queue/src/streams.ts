export const DEPLOY_STREAM = "runix:deployments";

 export async function enqueueDeployment(client: any, deploymentId: string) {
    await client.xAdd(DEPLOY_STREAM, "*", { deploymentId })
 }  
    
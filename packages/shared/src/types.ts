export type deploymentMode = "serverless" | "server" | "static" | "compose"
export type deploymentStatus ="QUEUE"| "BUILDING"| "RUNNING" | "FAILED"

export interface Project {
    id :string
    name : string
    slug : string
    repoUrl : string
    deploymentMode :deploymentMode
}

export interface Deployment {
    id: string
    ProjectId: string
    deploymentStatus : deploymentStatus
    createdAt : Date
}

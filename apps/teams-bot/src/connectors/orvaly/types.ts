/** One piece of Orvaly call transcript. */
export interface TranscriptChunk {
    id: string;      // stable id if Orvaly gives one, else a hash
    speaker?: string;
    text: string;
    ts?: string;     // ISO time if available
}

export interface ToolNames {
    listen: string;
    say: string;
}

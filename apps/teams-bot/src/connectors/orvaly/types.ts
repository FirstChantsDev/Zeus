/** One piece of Orvaly call transcript. */
export interface TranscriptChunk {
    id: string;      // stable id if Orvaly gives one, else a hash
    speaker?: string;
    text: string;
    ts?: string;     // ISO time if available
    /** Orvaly's `from`: "team", or "guest" for someone outside the business */
    origin?: string;
}

export interface ToolNames {
    listen: string;
    say: string;
    /** Takes the "Bring my agent" code (or a call link) and returns the seat. */
    join?: string;
    /** Ends the seat when the meeting finishes. */
    leave?: string;
}

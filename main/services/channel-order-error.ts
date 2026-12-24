/** A refusal from the channel-order inbox, with the HTTP status and code to answer with. */
export class ChannelOrderError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ChannelOrderError';
  }
}

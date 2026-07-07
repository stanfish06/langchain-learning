import { useState } from "react";

export type ChatMessage = {
    id: number;
    role: "user" | "agent" | "tool";
    text: string;
    name?: string;
    input?: string;
    output?: string;
    error?: string;
    status?: "running" | "finished" | "error";
};

let messageId = 0;

const nextMessageId = () => messageId++;

const formatToolValue = (value: unknown, maxLength = 700) => {
    let text: string;
    if (typeof value === "string") {
        text = value;
    } else {
        try {
            text = JSON.stringify(value) ?? String(value);
        } catch {
            text = String(value);
        }
    }

    return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
};

export const useAgent = (agent: any) => {
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const sqliteWriteConfig = {
        configurable: {
            thread_id: "1",
            checkpoint_ns: ""
        }
    };
    const sqliteReadConfig = {
        configurable: {
            thread_id: "1"
        }
    };
    const sendToAgent = async (text: string) => {
        setMessages(previousMessages => [
            ...previousMessages,
            { id: nextMessageId(), role: "user", text },
        ]);
        setIsLoading(true);
        let errorMessage: string | undefined;
        try {
            // const result = await agent.invoke({
            //     messages: [{ role: "user", content: text }],
            // }, sqliteWriteConfig);
            // const content = result?.messages?.at(-1)?.content ?? result;
            // response = typeof content === "string" ? content : JSON.stringify(content);
            const stream = await agent.streamEvents(
                { messages: [{ role: "user", content: text }] },
                { ...sqliteWriteConfig, version: "v3" },
            );

            const consumeMessages = async () => {
                for await (const message of stream.messages) {
                    const agentMessageId = nextMessageId();
                    let response = "";
                    setMessages(prev => [...prev, { id: agentMessageId, role: "agent", text: response }]);
                    for await (const token of message.reasoning) {
                        response += response.trim() ? token : `[thinking] ${token}`;
                        // response += token;
                        const messageText = response;
                        setMessages(prev => prev.map(previousMessage =>
                            previousMessage.id === agentMessageId && previousMessage.role === "agent"
                                ? { ...previousMessage, text: messageText }
                                : previousMessage
                        ));
                    }
                    for await (const token of message.text) {
                        response += token;
                        const messageText = response;
                        setMessages(prev => prev.map(previousMessage =>
                            previousMessage.id === agentMessageId && previousMessage.role === "agent"
                                ? { ...previousMessage, text: messageText }
                                : previousMessage
                        ));
                    }
                }
            };

            const consumeToolCalls = async () => {
                const pendingToolCalls: Promise<void>[] = [];
                for await (const toolCall of stream.toolCalls) {
                    const toolMessageId = nextMessageId();
                    setMessages(prev => [
                        ...prev,
                        {
                            id: toolMessageId,
                            role: "tool",
                            text: "",
                            name: toolCall.name,
                            input: formatToolValue(toolCall.input, 500),
                            status: "running",
                        },
                    ]);

                    pendingToolCalls.push((async () => {
                        let status: "finished" | "error" = "finished";
                        let output: string | undefined;
                        let error: string | undefined;
                        try {
                            output = formatToolValue(await toolCall.output);
                            const reportedStatus = await toolCall.status;
                            status = reportedStatus === "error" ? "error" : "finished";
                            const reportedError = await toolCall.error;
                            error = reportedError ? String(reportedError) : undefined;
                        } catch (err) {
                            status = "error";
                            error = err instanceof Error ? err.message : String(err);
                        }

                        setMessages(prev => prev.map(previousMessage =>
                            previousMessage.id === toolMessageId && previousMessage.role === "tool"
                                ? {
                                    ...previousMessage,
                                    status,
                                    ...(output !== undefined ? { output } : {}),
                                    ...(error !== undefined ? { error } : {}),
                                }
                                : previousMessage
                        ));
                    })());
                }
                await Promise.all(pendingToolCalls);
            };

            await Promise.all([consumeMessages(), consumeToolCalls()]);
        }
        catch (err) {
            errorMessage = `Error: ${(err as Error).message}`;
        } finally {
            setIsLoading(false);
        }
        if (errorMessage) {
            setMessages(prev => [...prev, { id: nextMessageId(), role: "agent", text: errorMessage }]);
        }
    };

    return { messages, sendToAgent, isLoading };
};

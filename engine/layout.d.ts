export type Item = {
    id: string;
    type?: string;
    params?: Record<string, unknown>;
    after?: string[];
    every?: number;
    for_each?: string;
    times?: string;
    first?: Record<string, string>;
    pipeline?: Item[];
};
export type Items = {
    pre: Item[];
    parts: Record<string, Item[]>;
    post: Item[];
};
export type RunKind = 'task' | 'batch' | 'fanout' | 'runner' | 'repeat';
export type Run = {
    key: string;
    id: string;
    kind: RunKind;
    item: Item;
    scope: string;
    depth: number;
    after: string[];
    gets: string[];
    start: string[];
    source: string | null;
    parent: string | null;
    entry: {
        of: string;
        index: number;
    } | null;
    count: number | null;
};
export declare function layOut(items: Items, parts: {
    name: string;
    type: string;
    cancelled?: boolean;
}[], count: (key: string) => number | undefined, keptOpen: (type: string) => boolean): Run[];

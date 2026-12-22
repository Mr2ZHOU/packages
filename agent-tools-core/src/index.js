export class ProviderRegistry {
    providers = [];
    register(provider) {
        this.providers.push(provider);
        return this;
    }
    build(name, context) {
        for (const provider of this.providers) {
            const tool = provider.build(name, context);
            if (tool)
                return tool;
        }
        return null;
    }
    listAll() {
        return this.providers.flatMap((provider) => provider.list());
    }
}
//# sourceMappingURL=index.js.map
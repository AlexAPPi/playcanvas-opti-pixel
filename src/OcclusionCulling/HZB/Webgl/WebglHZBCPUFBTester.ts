// Default shader includes
import cullBoundingBoxVS from "./TesterShader/CullBoundingBox.glsl.js";
import getBoundingBoxVS from "./TesterShader/GetBoundingBox.glsl.js";
import getRectDepthVS from "./TesterShader/GetRectDepth.glsl.js";
import getDepthVS from "./TesterShader/GetDepth.glsl.js";
import getFlagsVS from "./TesterShader/GetFlags.glsl.js";
import mainVS from "./TesterShader/Main.glsl.js";
import pc from "../../../engine.js";
import { HZBTStateQueue } from "./HZBTStateQueue.js";
import { WebglHierarchicalZBuffer } from "./WebglHierarchicalZBuffer.js";
import { getDebugInfo } from "../TesterDebugInfo.js";
import type { IHierarchicalZBufferTester } from "../IHierarchicalZBufferTester.js";
import type { IGPU2CPUReadbackOcclusionCullingTester, TOcclusionResult, TUnicalId } from "../../IOcclusionCullingTester.js";
import { executeTransformFeedbackShader } from "../../../Extras/TransformFeedbackHelpers.js";
import { IAABBStore } from "../../../Extras/IAABBStore.js";

export class WebglHZBCPUFBTester implements IHierarchicalZBufferTester, IGPU2CPUReadbackOcclusionCullingTester {

    readonly _ocTesterType = "gpu2cpu_readback_oct";

    private _hzb: WebglHierarchicalZBuffer;
    private _shader: pc.Shader;
    private _hzbScope1: pc.ScopeId;
    private _hzbScope2: pc.ScopeId;
    private _hzbSizeScope: pc.ScopeId;
    private _screenSizeScope: pc.ScopeId;
    private _uHZBUvFactorScope: pc.ScopeId;
    private _centersTextureScope: pc.ScopeId;
    private _halfExtentsTextureScope: pc.ScopeId;
    private _matrixViewProjectionScope: pc.ScopeId;
    private _queue: HZBTStateQueue;
    private _aabbStore: IAABBStore;
    private _modelViewProjection = new pc.Mat4();

    /**
     * In-flight PBO slots. Default `3`, clamped to at least `2`.
     * Chromium can hold a capture for two frames, so the default is 3.
     */
    public get readbackSlots() { return this._queue.slotCount; }
    public set readbackSlots(value: number) { this._queue.slotCount = value; }

    /** Frames from a capture to its earliest copy. Default `1`, clamped to at least `1`. */
    public get minReadbackLag() { return this._queue.minReadbackLag; }
    public set minReadbackLag(value: number) { this._queue.minReadbackLag = value; }

    /**
     * Frames, counted from the capture, a published answer stays valid; past
     * that every id reads `OCCLUSION_UNKNOWN`. Default `10`.
     */
    public get maxResultAge() { return this._queue.maxResultAge; }
    public set maxResultAge(value: number) { this._queue.maxResultAge = value; }

    /**
     * Submit a TF capture every N {@link frameUpdate} ticks that try to
     * reserve a fill slot. {@link frameUpdate} and {@link frameRender} still
     * publish, one slot per frame.
     * Default `1`. Raise on devices where `getBufferSubData` hitches.
     */
    public get readbackPeriod() { return this._queue.readbackPeriod; }
    public set readbackPeriod(value: number) { this._queue.readbackPeriod = value; }

    public get hzb() { return this._hzb; }
    public set hzb(v: WebglHierarchicalZBuffer) {
        this._hzb = v;
        this._updateScopes();
        this._updateShader();
    }

    constructor(hzb: WebglHierarchicalZBuffer, aabbStore: IAABBStore) {
        this._hzb = hzb;
        this._aabbStore = aabbStore;
        this._queue = new HZBTStateQueue(hzb.device, aabbStore.indexManager);
        this._updateScopes();
        this._updateShader();
    }

    public lock(boundingBox: pc.BoundingBox, matrix?: pc.Mat4, extra1: number = 0, extra2: number = 0): TUnicalId {
        return this._aabbStore.lock(boundingBox, matrix, extra1, extra2);
    }

    public lockMinMaxScalars(data: ArrayLike<number>, offset: number, matrix?: pc.Mat4, extra1?: number, extra2?: number): TUnicalId {
        return this._aabbStore.lockMinMaxScalars(data, offset, matrix, extra1, extra2);
    }

    public unlock(id: TUnicalId): void {
        this._aabbStore.unlock(id);
    }

    private _clearScopes() {
    }

    private _updateScopes() {
        this._clearScopes();
        this._uHZBUvFactorScope = this._hzb.device.scope.resolve("uHZBUvFactor");
        this._hzbSizeScope = this._hzb.device.scope.resolve("uHZBSize");
        this._screenSizeScope = this._hzb.device.scope.resolve("uScreenSize");
        this._centersTextureScope = this._hzb.device.scope.resolve("uCentersTexture");
        this._halfExtentsTextureScope = this._hzb.device.scope.resolve("uHalfExtentsTexture");
        this._matrixViewProjectionScope = this._hzb.device.scope.resolve("uMatrixViewProjection");
        this._hzbScope1 = this._hzb.device.scope.resolve("uHZB1");
        this._hzbScope2 = this._hzb.device.scope.resolve("uHZB2");
    }

    private _updateShader(
        customDefines?: Map<string, string>,
        customIncludes?: Map<string, string>
    ) {
        const vertexIncludes = new Map();
        const vertexDefines = new Map();
        const mipLevels = this.hzb.mipLevels;
        const minLevel = 0;
        const maxLevel = mipLevels - 1;

        if (!this.hzb.isColor()) {
            vertexDefines.set("READ_DEPTH", "");
        }
        else if (this.hzb.isFloat16()) {
            vertexDefines.set("DEPTH_IS_FLOAT16", "");
        }
        else if (this.hzb.isFloat32()) {
            vertexDefines.set("DEPTH_IS_FLOAT", "");
        }

        vertexDefines.set("MIN_LEVEL", minLevel.toFixed(1));
        vertexDefines.set("MAX_LEVEL", maxLevel.toFixed(1));

        vertexIncludes.set("mainVS", mainVS);
        vertexIncludes.set("getFlagsVS", getFlagsVS);
        vertexIncludes.set("getDepthVS", getDepthVS);
        vertexIncludes.set("getRectDepthVS", getRectDepthVS);
        vertexIncludes.set("getBoundingBoxVS", getBoundingBoxVS);
        vertexIncludes.set("cullBoundingBoxVS", cullBoundingBoxVS);

        if (customDefines) {
            for (const def of customDefines) {
                vertexDefines.set(def[0], def[1]);
            }
        }

        if (customIncludes) {
            for (const inc of customIncludes) {
                vertexIncludes.set(inc[0], inc[1]);
            }
        }

        this._shader?.destroy();
        this._shader = pc.ShaderUtils.createShader(this._hzb.device, {
            uniqueName: "HZB_OCCLUSION_SHADER",
            useTransformFeedback: true,
            vertexGLSL: `#include "mainVS"`,
            fragmentGLSL: "void main(void) { gl_FragColor = vec4(1.0); }",
            vertexDefines: vertexDefines,
            vertexIncludes: vertexIncludes,
            attributes: {
                aBoundingBoxIndex: pc.SEMANTIC_POSITION,
            }
        });

        const gl = this._hzb.device.gl;
        const glProgram = this._shader.impl.glProgram;

        gl.transformFeedbackVaryings(glProgram, ["out_flags"], gl.INTERLEAVED_ATTRIBS);
        gl.linkProgram(glProgram);
    }

    public setShaderProps(defines?: Map<string, string>, includes?: Map<string, string>) {
        this._updateShader(defines, includes);
    }

    public destroy() {
        this._clearScopes();
        this._shader?.destroy();
        this._queue?.destroy();
    }

    public resize(): void {
        this._queue?.resize();
    }

    public frameUpdate(dt: number) {
        this._queue.frameUpdate(dt);
    }

    public frameRender(): void {
        this._queue.frameRender();
    }

    public frameEnd(): void {
        this._queue.frameEnd();
    }

    public enqueue(index: number, extra?: number | number[] | undefined) {
        return this._queue.enqueue(index, extra);
    }

    private _internalTest(camera: pc.Camera) {

        const state = this._queue.fillSlot;
        const viewMatrix = camera.viewMatrix;
        const projectionMatrix = camera.projectionMatrix;

        this._modelViewProjection.mul2(projectionMatrix, viewMatrix);

        if (!state) {
            return;
        }

        if (state.count <= 0) {
            this._queue.releaseFill();
            return;
        }

        state.beforeFill();

        const outputBuffer = state.outputBuffer;
        const vertexBuffer = state.indexQueue.buffer;
        if (!outputBuffer || !vertexBuffer) {
            this._queue.releaseFill();
            return;
        }

        const count = Math.min(state.count, outputBuffer.numVertices);
        const uvFactor = this.hzb.uvFactor;

        _screenSizeArr[0] = this.hzb.screenWidth;
        _screenSizeArr[1] = this.hzb.screenHeight;

        _hzbSizeArr[0] = this.hzb.width;
        _hzbSizeArr[1] = this.hzb.height;

        _hzbUvFactorArr[0] = uvFactor[0];
        _hzbUvFactorArr[1] = uvFactor[1];

        this._centersTextureScope.setValue(this._aabbStore.centersTexture);
        this._halfExtentsTextureScope.setValue(this._aabbStore.halfExtentsTexture);
        this._screenSizeScope.setValue(_screenSizeArr);
        this._hzbSizeScope.setValue(_hzbSizeArr);
        this._uHZBUvFactorScope.setValue(_hzbUvFactorArr);

        // TODO: mobile android hzb mips slowed
        this._hzbScope1.setValue(this._hzb.texture);
        this._hzbScope2.setValue(this._hzb.texture2);

        this._matrixViewProjectionScope.setValue(this._modelViewProjection.data);

        executeTransformFeedbackShader(
            this._shader,
            count,
            vertexBuffer,
            outputBuffer
        );

        this._queue.submitFill();
    }

    public execute(camera: pc.Camera) {
        if (this.hzb.enabled && !this.hzb.resizePending) {
            this._aabbStore.update();
            this._internalTest(camera);
        }
    }

    public getData(index: number): number {
        return this._queue.getData(index);
    }

    public getOcclusionStatus(index: number): TOcclusionResult {
        return this._queue.getOcclusionStatus(index);
    }

    public getDebugInfo(index: number) {
        this._aabbStore.get(index, _boundingBox);
        return getDebugInfo(this.hzb, this._modelViewProjection, _boundingBox);
    }
}

const _hzbSizeArr = new Float32Array(2);
const _screenSizeArr = new Float32Array(2);
const _hzbUvFactorArr = new Float32Array(2);
const _boundingBox = new pc.BoundingBox();
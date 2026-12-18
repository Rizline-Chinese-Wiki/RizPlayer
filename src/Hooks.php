<?php
/**
 * RizPlayer - Rizline Chart Player Extension for MediaWiki
 *
 * @license MIT
 */

namespace MediaWiki\Extension\RizPlayer;

use MediaWiki\Hook\ParserFirstCallInitHook;
use MediaWiki\MediaWikiServices;
use MediaWiki\Title\Title;
use Parser;
use PPFrame;
use Throwable;

class Hooks implements ParserFirstCallInitHook {

	/**
	 * Register the <rizplayer> tag
	 */
	public function onParserFirstCallInit( $parser ) {
		$parser->setHook( 'rizplayer', [ self::class, 'renderPlayer' ] );
	}

	/**
	 * Get local mapping file path
	 */
	private static function getMappingFilePath(): string {
		global $wgExtensionDirectory;
		return $wgExtensionDirectory . '/RizPlayer/data/track_mapping.json';
	}

	/**
	 * Fetch Track_mapping.json content from the wiki page (DB-backed)
	 */
	private static function updateTrackMapping(): ?array {
		$response = null;

		// Try to get content from wiki page via DB
		try {
			$title = Title::newFromText( 'Track_mapping.json' );
			if ( $title && $title->exists() ) {
				$wikiPage = MediaWikiServices::getInstance()->getWikiPageFactory()->newFromTitle( $title );
				if ( $wikiPage ) {
					$content = $wikiPage->getContent();
					if ( $content && method_exists( $content, 'getText' ) ) {
						$response = $content->getText();
					}
				}
			}
		} catch ( Throwable $e ) {
			// Fallback to HTTP below
		}

		// Fallback: try HTTP (may fail due to CDN/WAF)
		if ( $response === null ) {
			$mappingUrl = 'https://127.0.0.1/index.php/Track_mapping.json?action=raw';
			$http = MediaWikiServices::getInstance()->getHttpRequestFactory();
			$response = $http->get( $mappingUrl, [
				'timeout' => 10,
				'headers' => [ 'Host' => 'rizwiki.cn' ],
				'sslVerifyHost' => false,
				'sslVerifyCert' => false,
			] );
			if ( $response === false ) {
				wfDebug( "RizPlayer: Failed to fetch track mapping from $mappingUrl" );
				return null;
			}
		}

		if ( $response === null || $response === false ) {
			return null;
		}
		
		$mapping = json_decode( $response, true );
		if ( json_last_error() !== JSON_ERROR_NONE ) {
			wfDebug( 'RizPlayer: Failed to parse track mapping JSON: ' . json_last_error_msg() );
			return null;
		}
		
		// Save to local file
		$mappingFile = self::getMappingFilePath();
		$mappingDir = dirname( $mappingFile );
		
		if ( !is_dir( $mappingDir ) ) {
			if ( !mkdir( $mappingDir, 0755, true ) ) {
				wfDebug( "RizPlayer: Failed to create mapping directory: $mappingDir" );
				return $mapping;
			}
		}
		
		if ( file_put_contents( $mappingFile, json_encode( $mapping, JSON_PRETTY_PRINT ) ) === false ) {
			wfDebug( "RizPlayer: Failed to save mapping to: $mappingFile" );
		} else {
			wfDebug( "RizPlayer: Track mapping saved to: $mappingFile" );
		}
		
		return $mapping;
	}

	/**
	 * Load track mapping from local file or fetch from remote
	 */
	private static function loadTrackMapping(): ?array {
		$mappingFile = self::getMappingFilePath();
		
		// Check if local file exists and is not too old (24 hours)
		if ( file_exists( $mappingFile ) ) {
			$age = time() - filemtime( $mappingFile );
			if ( $age < 86400 ) { // 24 hours
				$content = file_get_contents( $mappingFile );
				if ( $content !== false ) {
					$mapping = json_decode( $content, true );
					if ( json_last_error() === JSON_ERROR_NONE ) {
						wfDebug( 'RizPlayer: Track mapping loaded from local file' );
						return $mapping;
					}
				}
			}
		}
		
		// Fetch fresh mapping
		return self::updateTrackMapping();
	}

	/**
	 * Look up song name in mapping and return the mapped file names
	 * @return array|null [chartName, audioName] or null if not found
	 */
	private static function getMappedFileNames( string $songName ): ?array {
		$mapping = self::loadTrackMapping();
		
		if ( $mapping === null || !isset( $mapping[$songName] ) ) {
			return null;
		}
		
		$songData = $mapping[$songName];
		
		// Get chart name from id (e.g., "PastelLines" from "PastelLines.RekuMochizuki.0")
		$chartName = null;
		if ( isset( $songData['id'] ) ) {
			$parts = explode( '.', $songData['id'] );
			$chartName = count( $parts ) > 0 ? $parts[0] : null;
		}
		
		// Get audio name from music (e.g., "pastellines" from "pastellines.rekumochizuki.0.acb")
		$audioName = null;
		if ( isset( $songData['music'] ) ) {
			$parts = explode( '.', $songData['music'] );
			$audioName = count( $parts ) > 0 ? $parts[0] : null;
		}
		
		// If no music field, fall back to chart name
		if ( $audioName === null ) {
			$audioName = $chartName;
		}
		
		return [ $chartName, $audioName ];
	}

	public static function isMappedAudioName( string $name ): bool {
		foreach ( self::loadTrackMapping() ?? [] as $song ) {
			$key = $song['music'] ?? $song['id'] ?? null;
			if ( is_string( $key ) && explode( '.', $key, 2 )[0] === $name ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Render the player
	 *
	 * @param string|null $input Tag content (unused)
	 * @param array $args Tag attributes
	 * @param Parser $parser Parser instance
	 * @param PPFrame $frame Frame instance
	 * @return string HTML output
	 */
	public static function renderPlayer( $input, array $args, Parser $parser, PPFrame $frame ): string {
		// Add our module
		$parser->getOutput()->addModules( [ 'ext.rizplayer.bootstrap' ] );

		// Parse arguments with defaults
		$songName = trim( $args['song'] ?? $args['songName'] ?? 'Untitled' );
		$chartUrl = trim( $args['chart'] ?? '' );
		$audioUrl = trim( $args['audio'] ?? '' );
		$difficulties = trim( $args['difficulties'] ?? $args['diff'] ?? 'IN' );
		$speed = floatval( $args['speed'] ?? 6.5 );
		$scale = floatval( $args['scale'] ?? 1 );
		$ratio = trim( $args['ratio'] ?? '9:16' );

		// Look up song in mapping
		$mappedNames = self::getMappedFileNames( $songName );
		$mappedChartName = $mappedNames[0] ?? null;
		$mappedAudioName = $mappedNames[1] ?? null;

		// Validate speed range
		if ( $speed < 1 ) $speed = 1;
		if ( $speed > 10 ) $speed = 10;

		// Parse difficulties into array
		$diffArray = array_filter( array_map( 'trim', explode( ',', $difficulties ) ) );
		if ( empty( $diffArray ) ) {
			$diffArray = [ 'IN' ];
		}

		// Determine initial difficulty and color (mr_/cn_ entries are declarations,
		// they enable the anomaly toggle but are skipped for the initial bar)
		$normalDiffs = array_values( array_filter(
			$diffArray,
			static function ( $d ) {
				return !preg_match( '/^(mr|cn)[_ ]?[A-Za-z]/i', $d );
			}
		) );
		if ( $normalDiffs === [] ) {
			$normalDiffs = $diffArray;
		}
		$currentDiff = end( $normalDiffs );

		// Variant toggle: mr_ -> 异象谱, cn_ -> 国服谱
		$variantType = '';
		$variantLabel = '';
		foreach ( $diffArray as $d ) {
			if ( preg_match( '/^mr[_ ]?[A-Za-z]/i', $d ) ) {
				$variantType = 'mr';
				$variantLabel = '异象谱';
				break;
			}
		}
		if ( $variantType === '' ) {
			foreach ( $diffArray as $d ) {
				if ( preg_match( '/^cn[_ ]?[A-Za-z]/i', $d ) ) {
					$variantType = 'cn';
					$variantLabel = '国服谱';
					break;
				}
			}
		}
		$variantLabel = $variantLabel !== '' ? $variantLabel : '异象谱';
		$hasVariant = $variantType !== '' && !( $chartUrl !== '' && $audioUrl !== '' );
		preg_match( '/^([A-Za-z]+)/', $currentDiff, $matches );
		$prefix = strtoupper( $matches[1] ?? 'IN' );

		$colorMap = [
			'EZ' => '#57E4C4',
			'HD' => '#FDBA61',
			'IN' => '#FE8661',
			'AT' => '#4C364B',
			'SP' => '#1D3152',
			'MR' => '#B76EFF',
			'CN' => '#5BC8F5'
		];
		$headerColor = $colorMap[$prefix] ?? '#ABCDEF';

		// Per-slot custom diff bar colors (colorN template args passed through the
		// Lua module as bar-colors JSON: {"4":"#b76eff"}). Keys are 1-based indexes
		// into the difficulties list; invalid colors are ignored.
		$barColors = [];
		$barColorsRaw = trim( $args['bar-colors'] ?? $args['barColors'] ?? '' );
		if ( $barColorsRaw !== '' ) {
			$decoded = json_decode( $barColorsRaw, true );
			if ( is_array( $decoded ) ) {
				foreach ( $decoded as $k => $v ) {
					$idx = (int)$k;
					$v = trim( (string)$v );
					if ( $idx >= 1 && preg_match( '/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/', $v, $m ) ) {
						$hex = $m[1];
						if ( strlen( $hex ) === 3 ) {
							$hex = $hex[0] . $hex[0] . $hex[1] . $hex[1] . $hex[2] . $hex[2];
						}
						$barColors[$idx] = '#' . strtolower( $hex );
					}
				}
			}
		}

		// Initial diff bar: anomaly toggle starts off, so use the custom color of the
		// initial (last normal) difficulty slot when one is defined
		$currentPos = 0;
		foreach ( $diffArray as $i => $d ) {
			if ( $d === $currentDiff ) {
				$currentPos = $i + 1;
				break;
			}
		}
		if ( $currentPos > 0 && isset( $barColors[$currentPos] ) ) {
			$headerColor = $barColors[$currentPos];
		}

		// Generate unique ID
		$playerId = 'rizplayer-' . wfRandomString( 8 );

		// Get assets path
		global $wgExtensionAssetsPath;
		$assetsPath = htmlspecialchars( "$wgExtensionAssetsPath/RizPlayer/resources", ENT_QUOTES );

		// Build HTML
		$html = self::buildPlayerHtml(
			$playerId,
			$songName,
			$chartUrl,
			$audioUrl,
			$diffArray,
			$normalDiffs,
			$speed,
			$scale,
			$ratio,
			$headerColor,
			$currentDiff,
			$assetsPath,
			$mappedChartName,
			$mappedAudioName,
			$variantType,
			$variantLabel,
			$hasVariant,
			$barColors
		);

		return $html;
	}

	/**
	 * Build the player HTML structure
	 */
	private static function buildPlayerHtml(
		string $playerId,
		string $songName,
		string $chartUrl,
		string $audioUrl,
		array $diffArray,
		array $normalDiffs,
		float $speed,
		float $scale,
		string $ratio,
		string $headerColor,
		string $currentDiff,
		string $assetsPath,
		?string $mappedChartName = null,
		?string $mappedAudioName = null,
		string $variantType = '',
		string $variantLabel = '异象谱',
		bool $hasVariant = false,
		array $barColors = []
	): string {
		$songNameEsc = htmlspecialchars( $songName, ENT_QUOTES );
		$chartUrlEsc = htmlspecialchars( $chartUrl, ENT_QUOTES );
		$audioUrlEsc = htmlspecialchars( $audioUrl, ENT_QUOTES );
		$diffsJson = htmlspecialchars( json_encode( $diffArray ), ENT_QUOTES );
		$headerColorEsc = htmlspecialchars( $headerColor, ENT_QUOTES );
		$currentDiffEsc = htmlspecialchars( $currentDiff, ENT_QUOTES );
		$ratioEsc = htmlspecialchars( $ratio, ENT_QUOTES );
		$mappedChartNameEsc = $mappedChartName !== null ? htmlspecialchars( $mappedChartName, ENT_QUOTES ) : '';
		$mappedAudioNameEsc = $mappedAudioName !== null ? htmlspecialchars( $mappedAudioName, ENT_QUOTES ) : '';

		// Ratio display text
		$ratioLabels = [ '9:16' => '9:16', '3:4' => '3:4', 'pc' => 'PC' ];
		$ratioText = $ratioLabels[$ratio] ?? '9:16';

		// Build HTML without heredoc to avoid MediaWiki parser issues
		$html = '<div id="' . $playerId . '" class="rizplayer-container" ';
		$html .= 'data-song="' . $songNameEsc . '" ';
		$html .= 'data-chart-name="' . $mappedChartNameEsc . '" ';
		$html .= 'data-audio-name="' . $mappedAudioNameEsc . '" ';
		$html .= 'data-chart="' . $chartUrlEsc . '" ';
		$html .= 'data-audio="' . $audioUrlEsc . '" ';
		$html .= "data-diffs='" . $diffsJson . "' ";
		$html .= 'data-speed="' . $speed . '" ';
		$html .= 'data-scale="' . $scale . '" ';
		$html .= 'data-ratio="' . $ratioEsc . '" ';
		$barColorsJson = $barColors ? htmlspecialchars( json_encode( $barColors ), ENT_QUOTES ) : '';
		if ( $barColorsJson !== '' ) {
			$html .= "data-bar-colors='" . $barColorsJson . "' ";
		}
		$html .= 'data-assets="' . $assetsPath . '">';

		// BMV-style table layout
		$html .= '<table class="rizplayer-table"><tbody>';

		// Row 1: Difficulty bar (colspan=2) — direct difficulty pills + optional anomaly/CN variant toggle
		$html .= '<tr><td class="rizplayer-diff-bar' . ( $hasVariant ? ' has-variant' : '' ) . '" colspan="2" style="background-color: ' . $headerColorEsc . ';">';
		$html .= '<div class="rizplayer-diff-bar-inner">';
		$html .= '<div class="rizplayer-diff-pills" role="group" aria-label="谱面难度">';
		$lastNormalIdx = count( $normalDiffs ) - 1;
		foreach ( $normalDiffs as $idx => $nd ) {
			$isActive = ( $idx === $lastNormalIdx );
			$ndEsc = htmlspecialchars( $nd, ENT_QUOTES );
			$html .= '<button type="button" class="rizplayer-diff-pill' . ( $isActive ? ' active' : '' ) . '" data-diff-index="' . $idx . '" aria-pressed="' . ( $isActive ? 'true' : 'false' ) . '">' . $ndEsc . '</button>';
		}
		$html .= '</div>';
		if ( $hasVariant ) {
			$variantLabelEsc = htmlspecialchars( $variantLabel, ENT_QUOTES );
			$variantTypeEsc = htmlspecialchars( $variantType, ENT_QUOTES );
			$html .= '<button type="button" class="rizplayer-diff-variant-btn" data-variant="' . $variantTypeEsc . '" aria-pressed="false" title="切换' . $variantLabelEsc . '">';
			$html .= '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2L12 2z"/></svg>';
			$html .= '<span>' . $variantLabelEsc . '</span>';
			$html .= '</button>';
		}
		$html .= '</div>';
		$html .= '</td></tr>';

		// Row 2: Ratio cell + Stage cell
		$html .= '<tr style="height:300px">';
		$html .= '<td width="15%" class="rizplayer-ratio-cell" style="text-align:center; background-color:#ABCDEF; cursor:pointer;">';
		$html .= '<div class="rizplayer-ratio-div" data-ratio="' . $ratioEsc . '" style="height:100%;">' . htmlspecialchars( $ratioText, ENT_QUOTES ) . '</div>';
		$html .= '</td>';
		$html .= '<td class="rizplayer-stage-cell" style="height:100%; position:relative">';

		// Stage
		$html .= '<div class="rizplayer-stage">';

		// Loading overlay with play button
		$html .= '<div class="rizplayer-overlay">';
		$html .= '<button class="rizplayer-play-btn">';
		$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
		$html .= '</button>';
		$html .= '<div class="rizplayer-loading" style="display:none">';
		$html .= '<div class="rizplayer-spinner"></div>';
		$html .= '<span>加载中...</span>';
		$html .= '</div>';
		$html .= '</div>';

		// Canvas
		$html .= '<canvas class="rizplayer-canvas"></canvas>';

		// Buffering indicator (shown when audio stalls)
		$html .= '<div class="rizplayer-buffering" style="display:none">';
		$html .= '<div class="rizplayer-spinner"></div>';
		$html .= '</div>';

		// Lock indicator (shows when locked/unlocked)
		$html .= '<div class="rizplayer-lock-indicator">';
		$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/></svg>';
		$html .= '<span>已锁定</span>';
		$html .= '</div>';

		// Floating unlock button (only visible when locked)
		$html .= '<button class="rizplayer-unlock-btn" title="解锁">';
		$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 17c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm6-9h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h1.9c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z"/></svg>';
		$html .= '</button>';

		$html .= '</div>'; // stage

		$html .= '</td></tr>';
		$html .= '</tbody></table>';

		// Controls wrapper (direct child of container, outside table for cross-browser compat)
		$html .= '<div class="rizplayer-controls-wrapper">';

		// Progress bar - 移到控制栏上方
		$html .= '<div class="rizplayer-progress">';
		$html .= '<input type="range" class="rizplayer-progress-slider" min="0" max="100" value="0" step="0.1">';
		$html .= '</div>';

		// Controls toolbar
		$html .= '<div class="rizplayer-controls">';
		$html .= '<div class="rizplayer-ctrl-left">';
		// Pause button with SVG
		$html .= '<button class="rizplayer-btn rizplayer-pause-btn" title="播放/暂停">';
		$html .= '<svg class="icon-pause" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>';
		$html .= '<svg class="icon-play" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
		$html .= '</button>';
		// Restart button with SVG
		$html .= '<button class="rizplayer-btn rizplayer-restart-btn" title="重新开始">';
		$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/></svg>';
		$html .= '</button>';
		// Time display
		$html .= '<span class="rizplayer-time">0:00 / 0:00</span>';
		$html .= '</div>';

		$html .= '<div class="rizplayer-ctrl-right">';
		// Mixer button + panel
		$html .= '<div class="rizplayer-mixer-group">';
		$html .= '<button class="rizplayer-btn rizplayer-mixer-btn" title="混音器">';
		$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';
		$html .= '</button>';
			// Mixer panel (volume only; speed/rate moved to settings drawer)
			$html .= '<div class="rizplayer-mixer-panel">';
			$html .= '<div class="rizplayer-mixer-row"><span>音量</span><input type="range" class="rizplayer-master-vol" min="0" max="100" step="1" value="100"><span class="rizplayer-mixer-val">100</span></div>';
			$html .= '<div class="rizplayer-mixer-row"><span>打击音</span><input type="range" class="rizplayer-hit-vol" min="0" max="100" step="5" value="100"><span class="rizplayer-mixer-val">100</span></div>';
			$html .= '</div>';
			$html .= '</div>';
			// Settings drawer: speed + rate (anomaly/CN toggle lives prominently in the top difficulty bar)
			$html .= '<div class="rizplayer-drawer-group">';
			$html .= '<button class="rizplayer-btn rizplayer-drawer-btn" title="设置">';
			$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z"/></svg>';
			$html .= '</button>';
			$html .= '<div class="rizplayer-drawer-panel">';
			$html .= '<div class="rizplayer-mixer-row"><span>流速</span><input type="range" class="rizplayer-speed-slider" min="1" max="10" step="0.1" value="' . $speed . '"><span class="rizplayer-mixer-val">' . $speed . '</span></div>';
			$html .= '<div class="rizplayer-mixer-row"><span>倍速</span><input type="range" class="rizplayer-rate-slider" min="0.25" max="2" step="0.25" value="1"><span class="rizplayer-mixer-val">1</span></div>';
			$html .= '</div>';
			$html .= '</div>';
		// Fullscreen button
		$html .= '<button class="rizplayer-btn rizplayer-fullscreen-btn" title="全屏">';
		$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>';
		$html .= '</button>';
		// Lock button
		$html .= '<button class="rizplayer-btn rizplayer-lock-btn" title="锁定屏幕">';
		$html .= '<svg class="icon-unlocked" viewBox="0 0 24 24" fill="currentColor"><path d="M12 17c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm6-9h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6h1.9c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm0 12H6V10h12v10z"/></svg>';
		$html .= '<svg class="icon-locked" viewBox="0 0 24 24" fill="currentColor"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/></svg>';
		$html .= '</button>';
		// Export button (hidden on mobile)
		$html .= '<button class="rizplayer-btn rizplayer-export-btn" title="导出视频">';
		$html .= '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="8" fill="#ff4444"/><circle cx="12" cy="12" r="4" fill="#fff"/></svg>';
		$html .= '</button>';
		$html .= '</div>';
		$html .= '</div>'; // controls
		$html .= '</div>'; // controls-wrapper
		$html .= '</div>'; // container

		return $html;
	}
}

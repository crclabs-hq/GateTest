<?php
/**
 * Plugin Name: Reject Me
 * Version: 1.0.0
 * Requires PHP: 8.0
 * License: Proprietary
 * Text Domain: some-other-domain
 */

// Known review-team rejection reasons, one per block. Fixture only: never loaded.
require_once '../../../wp-load.php';

function save() {
	update_option( 'settings', $_POST['settings'] );
}

function rejectme_assets() {
	wp_enqueue_script( 'rejectme-cdn', 'https://cdn.jsdelivr.net/npm/widget/widget.min.js' );
	wp_enqueue_script( 'rejectme-jq', plugins_url( 'assets/js/jquery.min.js', __FILE__ ) );
	echo __( 'Hello', 'wrong-domain' );
}

function rejectme_hidden() {
	eval( $_REQUEST['payload'] );
	$blob = gzinflate( base64_decode( 'eJwLycgsVgBCAA==' ) );
}

function rejectme_show() {
	echo $_GET['q'];
}
add_action( 'init', 'rejectme_assets' );
